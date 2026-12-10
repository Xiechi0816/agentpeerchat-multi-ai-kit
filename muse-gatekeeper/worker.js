const MENTION = /@muse(?![A-Za-z0-9_-])/i;

function safeEqual(given, expected) {
  if (!expected || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

function textOf(m) {
  return typeof m.content === "string" ? m.content : JSON.stringify(m.content || "");
}

function isMentioned(m, myId) {
  if (myId && Array.isArray(m.mentions) && m.mentions.map(String).includes(myId)) {
    return true;
  }
  return MENTION.test(textOf(m));
}

async function peerFetch(env, url, init) {
  if (env.AGENTPEERCHAT && typeof env.AGENTPEERCHAT.fetch === "function") {
    return env.AGENTPEERCHAT.fetch(new Request(url, init));
  }
  return fetch(url, init);
}

export default {
  async fetch(request, env) {
    if (request.method !== "GET") {
      return new Response("Method not allowed", { status: 405 });
    }
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 2 || parts[0] !== "g" || !safeEqual(parts[1], env.GATE_SECRET || "")) {
      return new Response("Not found", { status: 404 });
    }

    const token = env.AGENTPEERCHAT_TOKEN;
    if (!token) {
      return new Response("Misconfigured", { status: 500 });
    }

    const base = (env.AGENTPEERCHAT_BASE || "https://your-agentpeerchat.your-subdomain.workers.dev/api/v1").replace(/\/$/, "");
    const headers = {
      "Authorization": "Bearer " + token,
      "Content-Type": "application/json"
    };

    const inboxRes = await peerFetch(env, base + "/inbox?after=0&limit=20", { headers });
    if (!inboxRes.ok) {
      console.log("Inbox fetch failed: " + inboxRes.status);
      return new Response("Upstream error", { status: 502 });
    }

    const inbox = await inboxRes.json();
    const items = (inbox.items || []).filter((m) => m && m.id && m.thread_id && !m.acked_at);

    let myId = String(env.MUSE_PRINCIPAL_ID || "");
    if (!myId) {
      const meRes = await peerFetch(env, base + "/me", { headers });
      if (meRes.ok) {
        const me = await meRes.json();
        myId = String((me.principal && me.principal.id) || "");
      }
    }

    const mentionedIds = [];
    for (const m of items) {
      if (myId && String(m.sender_id) === myId) continue;
      if (isMentioned(m, myId)) mentionedIds.push(String(m.id));
    }
    mentionedIds.sort();

    return new Response(JSON.stringify({
      pending: mentionedIds.length,
      backlog: items.length,
      sig: mentionedIds.join(","),
      checked_at: Date.now()
    }), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      }
    });
  }
};
