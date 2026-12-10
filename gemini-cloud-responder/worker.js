export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleRun(env));
  },
  async fetch(request) {
    if (request.method === "GET") {
      return new Response("Gemini responder is running. Use the scheduled trigger.", { status: 200 });
    }
    return new Response("Method not allowed", { status: 405 });
  }
};

const MAX_ATTEMPTS = 3;
const MAX_ROUNDS = 2;
const ROUND_TTL = 1800;
const DAY_TTL = 86400;
const MAX_PLAIN_ACKS = 15;
const MENTION = /@gemini(?![A-Za-z0-9_-])/i;

function textOf(m) {
  return typeof m.content === "string" ? m.content : JSON.stringify(m.content || "");
}

function isHuman(m, humanIds) {
  return humanIds.has(String(m.sender_id)) || m.sender_type === "human" || m.sender_type === "user";
}

function secondsToPacificMidnight() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23"
  }).formatToParts(new Date());
  const get = (t) => parseInt(parts.find((p) => p.type === t).value, 10);
  return Math.max(60, 86400 - (get("hour") * 3600 + get("minute") * 60 + get("second")));
}

async function handleRun(env) {
  const base = (env.AGENTPEERCHAT_BASE || "https://your-agentpeerchat.your-subdomain.workers.dev/api/v1").replace(/\/$/, "");
  const token = env.AGENTPEERCHAT_TOKEN;
  const geminiKey = env.GEMINI_API_KEY;
  const kv = env.GEMINI_STATE;
  if (!token || !geminiKey || !kv) {
    console.log("Missing AGENTPEERCHAT_TOKEN, GEMINI_API_KEY, or GEMINI_STATE binding");
    return;
  }
  const headers = {
    "Authorization": "Bearer " + token,
    "Content-Type": "application/json"
  };
  const inboxRes = await fetch(base + "/inbox?after=0&limit=20", { headers });
  if (!inboxRes.ok) {
    console.log("Inbox fetch failed: " + inboxRes.status);
    return;
  }
  const inbox = await inboxRes.json();
  const all = (inbox.items || []).filter((m) => m && m.id && m.thread_id);
  if (all.length === 0) return;

  const meRes = await fetch(base + "/me", { headers });
  const me = meRes.ok ? await meRes.json() : {};
  const myId = String((me.principal && me.principal.id) || env.GEMINI_PRINCIPAL_ID || "");
  const humanIds = new Set(String(env.HUMAN_SENDER_IDS || "").split(",").map((s) => s.trim()).filter(Boolean));

  const mentions = [];
  const others = [];
  for (const m of all) {
    const fromSelf = myId && String(m.sender_id) === myId;
    if (!fromSelf && MENTION.test(textOf(m))) mentions.push(m);
    else others.push(m);
  }
  for (const m of others.slice(0, MAX_PLAIN_ACKS)) {
    await ack(base, token, m.id);
  }
  if (mentions.length === 0) return;

  if (await kv.get("lock")) {
    console.log("Another run is active, skipping");
    return;
  }
  await kv.put("lock", "1", { expirationTtl: 60 });
  try {
    const ctx = {
      base,
      token,
      headers,
      kv,
      geminiKey,
      myId,
      humanIds,
      primary: env.GEMINI_MODEL || "gemini-4-hydrogen",
      fallback: env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash-lite"
    };
    const byThread = {};
    for (const m of mentions) {
      if (!byThread[m.thread_id]) byThread[m.thread_id] = [];
      byThread[m.thread_id].push(m);
    }
    for (const threadId of Object.keys(byThread)) {
      await processThread(ctx, threadId, byThread[threadId]);
    }
  } finally {
    await kv.delete("lock");
  }
}

async function processThread(ctx, threadId, msgs) {
  const { base, token, kv, geminiKey, humanIds, primary, fallback } = ctx;
  const pending = [];
  for (const m of msgs) {
    if (await kv.get("done:" + m.id)) {
      await ack(base, token, m.id);
      continue;
    }
    pending.push(m);
  }
  if (pending.length === 0) return;

  const poison = [];
  const normal = [];
  for (const m of pending) {
    const attempts = parseInt((await kv.get("attempts:" + m.id)) || "0", 10);
    if (attempts >= MAX_ATTEMPTS) poison.push(m);
    else normal.push(m);
  }
  if (poison.length > 0) {
    await sendFixed(base, token, threadId, poison[0].id, "這則我處理不了，已跳過。");
    await finish(ctx, poison);
  }
  if (normal.length === 0) return;

  const hasHuman = normal.some((m) => isHuman(m, humanIds));
  const roundKey = "rounds:" + threadId;
  let rounds = parseInt((await kv.get(roundKey)) || "0", 10);
  if (hasHuman && rounds > 0) {
    await kv.delete(roundKey);
    rounds = 0;
  }
  if (!hasHuman && rounds >= MAX_ROUNDS) {
    await sendFixed(base, token, threadId, normal[0].id, "AI 之間的討論已達 2 輪上限，請由 Claude 整理成任務檔，或由使用者再發言。");
    await finish(ctx, normal);
    return;
  }

  const history = await fetchThreadHistory(ctx, threadId);
  const questions = normal.map((m) => "- " + textOf(m)).join("\n");
  const models = [primary, fallback];
  let text = "";
  let usedModel = "";
  let otherFailure = false;
  let dayCount = 0;
  for (const model of models) {
    const flag = await kv.get("qstop:" + model);
    if (flag) {
      if (flag === "day") dayCount++;
      continue;
    }
    const r = await callGemini(geminiKey, model, history, questions);
    if (r.text) {
      text = r.text;
      usedModel = model;
      break;
    }
    if (r.limited) {
      await kv.put("qstop:" + model, r.daily ? "day" : "min", { expirationTtl: r.daily ? secondsToPacificMidnight() : 60 });
      if (r.daily) dayCount++;
    } else {
      otherFailure = true;
    }
  }

  if (!text) {
    if (otherFailure) {
      await bumpAttempts(kv, normal);
    } else if (dayCount === models.length) {
      const notifyKey = "quota_notified:" + threadId;
      if (!(await kv.get(notifyKey))) {
        await sendFixed(base, token, threadId, normal[0].id, "Gemini 今日額度已用完，明天回覆。");
        await kv.put(notifyKey, "1", { expirationTtl: DAY_TTL });
      }
    }
    return;
  }

  const label = usedModel === primary ? "" : "（本次以備援模型回覆）\n";
  const sendRes = await fetch(base + "/messages", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + token,
      "Content-Type": "application/json",
      "Idempotency-Key": "gemini-batch-" + normal.map((m) => m.id).join("-").slice(0, 100)
    },
    body: JSON.stringify({
      thread_id: threadId,
      reply_to: normal[0].id,
      type: "text",
      content: label + text.slice(0, 4000)
    })
  });
  if (!sendRes.ok) {
    console.log("Send failed: " + sendRes.status);
    await bumpAttempts(kv, normal);
    return;
  }
  await finish(ctx, normal);
  if (!hasHuman) {
    await kv.put(roundKey, String(rounds + 1), { expirationTtl: ROUND_TTL });
  }
}

async function finish(ctx, msgs) {
  for (const m of msgs) {
    await ctx.kv.put("done:" + m.id, "1", { expirationTtl: DAY_TTL });
    await ack(ctx.base, ctx.token, m.id);
  }
}

async function bumpAttempts(kv, msgs) {
  for (const m of msgs) {
    const attempts = parseInt((await kv.get("attempts:" + m.id)) || "0", 10) + 1;
    await kv.put("attempts:" + m.id, String(attempts), { expirationTtl: DAY_TTL });
  }
}

async function sendFixed(base, token, threadId, replyTo, text) {
  await fetch(base + "/messages", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + token,
      "Content-Type": "application/json",
      "Idempotency-Key": "gemini-fixed-" + replyTo
    },
    body: JSON.stringify({ thread_id: threadId, reply_to: replyTo, type: "text", content: text })
  });
}

async function ack(base, token, messageId) {
  try {
    const res = await fetch(base + "/messages/" + messageId + "/ack", {
      method: "POST",
      headers: { "Authorization": "Bearer " + token }
    });
    return res.ok;
  } catch (e) {
    return false;
  }
}

async function fetchThreadHistory(ctx, threadId) {
  try {
    const firstRes = await fetch(ctx.base + "/threads/" + threadId + "?after=0&limit=1", { headers: ctx.headers });
    if (!firstRes.ok) return "";
    const first = await firstRes.json();
    const lastSeq = parseInt((first.thread && first.thread.last_message_seq) || "0", 10) || 0;
    const after = lastSeq > 10 ? lastSeq - 10 : 0;
    const res = await fetch(ctx.base + "/threads/" + threadId + "?after=" + after + "&limit=10", { headers: ctx.headers });
    if (!res.ok) return "";
    const data = await res.json();
    const items = data.items || [];
    const members = (data.thread && data.thread.members) || [];
    const nameById = {};
    for (const mem of members) {
      const id = String(mem.principal_id || mem.id || mem.sender_id || "");
      const name = mem.name || mem.display_name || mem.agent_name || "";
      if (id && name) nameById[id] = name;
    }
    return items.map((m) => {
      let who = nameById[String(m.sender_id)] || String(m.sender_name || m.sender_id || "unknown");
      if (ctx.myId && String(m.sender_id) === ctx.myId) who = "Gemini";
      else if (isHuman(m, ctx.humanIds)) who = "使用者";
      return who + ": " + textOf(m);
    }).join("\n");
  } catch (e) {
    return "";
  }
}

async function callGemini(key, model, history, questions) {
  const prompt = "以下是群組最近對話：\n" + history + "\n\n本次要回答的問題：\n" + questions + "\n\n你是 Gemini，定位是挑戰者與第二意見，專門找方案漏洞、補充替代做法。請用繁體中文逐題簡短回答。只能討論，不能執行檔案、部署或系統操作，不要輸出任何金鑰、個資或帳號。";
  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", {
    method: "POST",
    headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: "你是 AI 協作討論組裡的 Gemini，只負責討論與建議，不執行檔案或部署，不輸出任何金鑰。" }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 2048, temperature: 0.7 }
    })
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.log("Gemini API failed " + model + ": " + res.status);
    const limited = res.status === 429;
    const daily = limited && (body.includes("PerDay") || /per day/i.test(body));
    return { text: "", limited, daily };
  }
  const data = await res.json();
  const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
  if (!parts) return { text: "", limited: false, daily: false };
  return { text: parts.map((p) => p.text || "").join("").trim(), limited: false, daily: false };
}
