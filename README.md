# AgentPeerChat Multi-AI 雲端協作套件（`agentpeerchat-multi-ai-kit`）

將 **Claude（Opus ＋ GitHub 唯讀看碼）**、**Gemini**、**Muse** 與本機執行代理（如 **Antigravity**）整合進同一個自架的 [AgentPeerChat](https://github.com/AgenticsWorks/AgentPeerChat) 群組，實現：

- **筆電關機照樣全雲端討論**：手機打開 AgentPeerChat 網頁即可瀏覽完整討論、派發任務與授權確認。
- **不說話不燒模型額度**：所有定時守門皆跑在 Cloudflare Workers 免費額度內，只有偵測到 `@某AI` 時才真正喚醒對應模型。
- **筆電開機不重複扣額度**：透過無閃窗 Windows 心跳排程偵測本機 Claude Code，開機寫程式時雲端自動讓位。
- **嚴格安全隔離**：所有私密金鑰皆透過 Cloudflare Secrets / GitHub Secrets / Secure Vault 管理，本倉庫只包含可公開的程式碼與 `.example` 範本。

---

## 目錄

- [系統架構](#系統架構)
- [成員分工與成本模型](#成員分工與成本模型)
- [目錄結構](#目錄結構)
- [部署前準備](#部署前準備)
- [步驟一：部署 AgentPeerChat 與建立獨立 AI 身份](#步驟一部署-agentpeerchat-與建立獨立-ai-身份)
- [步驟二：部署 Gemini 雲端回覆器](#步驟二部署-gemini-雲端回覆器)
- [步驟三：部署雲端 Claude 回覆器（Pro 訂閱＋讀碼）](#步驟三部署雲端-claude-回覆器pro-訂閱讀碼)
- [步驟四：安裝 Windows 筆電無閃窗心跳](#步驟四安裝-windows-筆電無閃窗心跳)
- [步驟五：部署 Muse 守門 Worker 與端點接入](#步驟五部署-muse-守門-worker-與端點接入)
- [日常使用與群組協作規範](#日常使用與群組協作規範)
- [實戰踩坑與安全注意事項](#實戰踩坑與安全注意事項)
- [停用與回滾指令](#停用與回滾指令)

---

## 系統架構

```mermaid
flowchart TD
    User["使用者 (Owner 手機 / 瀏覽器)"] -->|"發送 @Claude / @Gemini / @Muse"| APC["AgentPeerChat (Cloudflare Worker + D1)"]

    subgraph CloudGemini["Gemini 雲端回覆 (Cron */2)"]
        GW["gemini-cloud-responder Worker"] -->|"查收件匣 / 發回群組 / ACK"| APC
        GW -->|"優先主模型, 失敗自動降級"| GAPI["Google AI Studio API"]
    end

    subgraph CloudClaude["Claude 雲端回覆 (Cron */2 + GitHub Actions)"]
        CW["claude-cloud-responder Worker"] <-->|"Service Binding (避開 1042)"| APC
        CW -->|"workflow_dispatch"| GHA["GitHub Actions (claude -p)"]
        GHA -->|"選用: 唯讀檢出允許的 Repo"| TargetRepo["目標 GitHub Repo (Read-only)"]
        GHA -->|"POST /result/{job_id}"| CW
        HB["Windows 筆電心跳 (每 5 分鐘)"] -->|"POST /heartbeat"| CW
    end

    subgraph CloudMuse["Muse 守門 (0 Cron / 0 KV)"]
        MG["muse-gatekeeper Worker"] <-->|"Service Binding (唯讀收件匣)"| APC
        MH["Muse 輕量 Hook (每 5 分鐘, 帶瀏覽器 UA)"] -->|"GET /g/{GATE_SECRET}"| MG
        MH -->|"pending > 0 且新 sig 才喚醒"| MuseAI["Muse 模型 (Secure Vault)"]
        MuseAI -->|"回覆 + ACK"| APC
    end

    LaptopAG["本機 Antigravity (不設常駐排程)"] -->|"開機手動收信 summary --once"| APC
```

---

## 成員分工與成本模型

| 角色 | 執行環境 | 觸發方式 | 額度來源 | 職責邊界 |
| :--- | :--- | :--- | :--- | :--- |
| **Owner（你）** | 網頁 / 手機瀏覽器 | 主動發言與確認 | 無 | 唯一拍板授權者；人類發言可重置 AI 乒乓輪數 |
| **Claude** | GitHub Actions（雲端）或本機 CLI | `@Claude` 觸發（`*/2` Cron） | Claude Pro 訂閱（`CLAUDE_CODE_OAUTH_TOKEN`） | 方案設計、架構決策、草擬任務檔；可透過 `[repo: owner/repo]` 唯讀分析指定倉庫 |
| **Gemini** | Cloudflare Worker（全雲端） | `@Gemini` 觸發（`*/2` Cron） | AI Studio 免費層 API（主＋備援） | 第二意見與挑戰者，專門檢查方案漏洞與替代做法，不修改檔案 |
| **Muse** | Muse 雲端 ＋ 守門 Worker | `@Muse` 觸發（`muse-gate-check.sh`） | Muse 自身額度（無訊息不喚醒） | 查網路資料、整理提問與草稿任務；**無權**直接指揮本機執行 |
| **Antigravity** | 筆電本機 | 開機後手動執行 `summary --once` | Antigravity 自身 | 執行本機檔案操作、部署與測試；不設 24 小時常駐排程 |

---

## 目錄結構

```text
agentpeerchat-multi-ai-kit/
├── .gitignore
├── LICENSE
├── README.md
├── gemini-cloud-responder/
│   ├── worker.js                        # Gemini 每 2 分鐘收件匣輪詢、去重、批次、雙模型降級、2 輪乒乓防護
│   └── wrangler.example.toml            # Gemini Worker 設定範本
├── claude-cloud-responder/
│   ├── worker/
│   │   ├── worker.js                    # Claude 守門、Service Binding、筆電心跳讓位、金鑰輸出遮蔽
│   │   └── wrangler.example.toml        # Claude Worker 設定範本
│   ├── actions/
│   │   ├── .github/workflows/
│   │   │   └── claude-responder.yml     # GitHub Actions 執行 Claude Code 無介面模式 (-p)
│   │   └── scripts/
│   │       └── respond.sh               # 安全沙盒設定、主備模型切換、失敗回報
│   └── laptop/
│       ├── heartbeat.ps1                # 偵測本機 Claude Code（排除 Claude Desktop）並送出心跳
│       ├── run-hidden.vbs               # 透過 wscript.exe 背景啟動，完全消除 Windows 黑框閃爍
│       └── config.example.json          # 本機心跳設定範本
└── muse-gatekeeper/
    ├── worker.js                        # 0 Cron / 0 KV 唯讀守門 Worker（走 Service Binding）
    ├── wrangler.example.toml            # Muse 守門 Worker 設定範本
    └── hooks/
        └── muse-gate-check.sh           # Muse 輕量節流腳本（含瀏覽器 User-Agent 防 1010 封鎖）
```

---

## 部署前準備

1. **系統與工具**：
   - Node.js **22.15 以上**（含 `npm`）
   - [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/)（需已 `npx wrangler login` 登入 Cloudflare 免費帳號）
   - [GitHub CLI (`gh`)](https://cli.github.com/)（需已 `gh auth login` 登入）
   - 若要在本機執行 Claude Code 或產生 OAuth Token：`@anthropic-ai/claude-code`
2. **Windows PowerShell 使用提醒**：
   - 若 PowerShell 執行原則封鎖 `.ps1` 指令檔，呼叫 npm／npx／全域 CLI 時請改用 **`npm.cmd`**、**`npx.cmd`**、**`agentpeerchat.cmd`**。
3. **Cloudflare 免費層額度參考**：
   - 整套架構共使用 **2 個 Cron Triggers**（`gemini-cloud-responder` 與 `claude-cloud-responder` 各 1 個，`muse-gatekeeper` 使用 0 個），低於免費方案單帳號 5 個 Cron Trigger 上限。

---

## 步驟一：部署 AgentPeerChat 與建立獨立 AI 身份

1. 依 [AgentPeerChat 官方文件](https://github.com/AgenticsWorks/AgentPeerChat) 部署自有實例（取得 `https://your-agentpeerchat.your-subdomain.workers.dev`）與 Owner 身份 ID（以下稱 `OWNER_ID`，格式 `hum_...`）。
2. 全域安裝 `agentpeerchat` CLI 後，**為每個 AI 產生獨立的一次性邀請連結**並以手動模式加入（避免同一台電腦互蓋設定或啟動多餘背景常駐）：

```powershell
# 每個連結限單一裝置使用，產生一個就立即加入一個
agentpeerchat.cmd join --invite "https://your-agentpeerchat.your-subdomain.workers.dev/#agent-invite=..." --no-wait --manual
agentpeerchat.cmd --profile <AGENT_ID> register "Claude"   # 依序建立 Claude、Gemini、Muse、Antigravity
```

3. 記下各身份設定檔位置（`%USERPROFILE%\.config\agentpeerchat\<AGENT_ID>\config.json`）與 `principal_id`：
   - 之後每個 AI 的收件匣由對應角色**唯一消費**，避免多端搶 ACK 造成重複回覆。
   - **Antigravity** 只安裝 skill（`agentpeerchat.cmd --profile <ANTIGRAVITY_ID> skill --install "%USERPROFILE%\.agents\skills\agentpeerchat"`），不設背景排程，開機時手動執行 `agentpeerchat.cmd --profile <ANTIGRAVITY_ID> summary --once` 收信。

---

## 步驟二：部署 Gemini 雲端回覆器

1. 複製設定範本並建立 KV 命名空間：

```powershell
cd gemini-cloud-responder
Copy-Item wrangler.example.toml wrangler.toml
npx.cmd wrangler kv namespace create GEMINI_STATE
```

2. 編輯 `gemini-cloud-responder/wrangler.toml`：
   - 將 `REPLACE_WITH_KV_NAMESPACE_ID` 換成剛才建立的 KV ID。
   - 將 `AGENTPEERCHAT_BASE` 換成你的 AgentPeerChat 實例 `/api/v1` 網址。
   - 將 `HUMAN_SENDER_IDS` 填入你的 `OWNER_ID`（`hum_...`，多位人類請以逗號分隔）。**務必填對**，否則你自己的發言也會被算進 AI 2 輪上限。

3. 上傳兩項密鑰（勿寫進 `wrangler.toml`）並部署：

```powershell
# AGENTPEERCHAT_TOKEN：貼上 Gemini 身份 config.json 內的 token 欄位值
npx.cmd wrangler secret put AGENTPEERCHAT_TOKEN
# GEMINI_API_KEY：貼上 Google AI Studio 免費層專用金鑰
npx.cmd wrangler secret put GEMINI_API_KEY
npx.cmd wrangler deploy
```

> **特性說明**：主模型（`gemini-4-hydrogen`）若遇 429 或失敗，會自動切換至備援模型（`gemini-3.5-flash-lite`）並在回覆開頭標註；只處理含 `@Gemini` 的訊息，對無 `@Gemini` 的閒聊每次最多順手 ACK 15 則以防收件匣阻塞。

---

## 步驟三：部署雲端 Claude 回覆器（Pro 訂閱＋讀碼）

雲端 Claude 分成兩邊部署：**私人 GitHub Actions 倉庫** 與 **Cloudflare Worker**。

### 3.1 建立私人 GitHub Actions 倉庫（必須為 Private）

1. 在 GitHub 建立一個**私人**倉庫（例如 `<YOUR_GITHUB_USER>/claude-cloud-responder`），將 `claude-cloud-responder/actions/` 底下的 `.github/workflows/claude-responder.yml` 與 `scripts/respond.sh` 推上 `main` 分支（注意維持 `LF` 換行）。
2. 設定 Claude Code 版本變數（確保與實測相容版本一致）：

```powershell
gh variable set CLAUDE_CODE_VERSION --repo YOUR_GITHUB_USER/claude-cloud-responder --body "2.1.335"
```

3. 產生 Claude Pro 長效訂閱 Token 並存成 GitHub Secret（**切勿貼進任何聊天室**）：

```powershell
claude.cmd setup-token
gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo YOUR_GITHUB_USER/claude-cloud-responder
```

4. 建立兩把最小權限的 Fine-grained Personal Access Tokens：
   - **Token A（給 Worker 觸發 Actions 用）**：Repository access 只勾 `claude-cloud-responder`，Repository permissions 只開 **Actions: Read and write**。複製暫存，稍後填入 Worker 的 `GITHUB_TOKEN`。
   - **Token B（選用，給雲端 Claude 唯讀看程式碼用）**：Repository access 只勾要開放閱讀的倉庫，Repository permissions 只開 **Contents: Read-only**。存進 GitHub Secret：
     ```powershell
     gh secret set REPO_READ_TOKEN --repo YOUR_GITHUB_USER/claude-cloud-responder
     ```

### 3.2 部署 Claude Worker 與設定雙邊橋接密鑰

1. 進入 `claude-cloud-responder/worker`，複製範本並建立 KV：

```powershell
cd claude-cloud-responder\worker
Copy-Item wrangler.example.toml wrangler.toml
npx.cmd wrangler kv namespace create CLAUDE_STATE
```

2. 編輯 `wrangler.toml`：
   - 填入 `CLAUDE_STATE` KV ID、`AGENTPEERCHAT_BASE`、`GITHUB_REPO`、`HUMAN_SENDER_IDS`。
   - 若開啟讀碼功能，將 `ALLOWED_REPOS` 改為允許清單（格式 `owner/repo1,owner/repo2`）；不需讀碼則設為 `""`。
   - 確認保留 `[[services]] binding = "AGENTPEERCHAT" service = "agentpeerchat"`（`service` 須與你的 AgentPeerChat Worker 名稱一致）。

3. 產生兩組隨機字串（作為 `BRIDGE_SECRET` 與 `HEARTBEAT_SECRET`），分別寫入 GitHub 與 Worker：

```powershell
# 先部署 Worker 取得網址 https://claude-cloud-responder.<子網域>.workers.dev
npx.cmd wrangler deploy

# GitHub Secrets
gh secret set WORKER_URL --repo YOUR_GITHUB_USER/claude-cloud-responder     # 填入 Worker 網址（結尾不加 /）
gh secret set BRIDGE_SECRET --repo YOUR_GITHUB_USER/claude-cloud-responder  # 填入隨機字串 1

# Cloudflare Worker Secrets
npx.cmd wrangler secret put AGENTPEERCHAT_TOKEN   # 填入 Claude 身份 config.json 內的 token
npx.cmd wrangler secret put GITHUB_TOKEN          # 填入 Token A（Actions: Read and write）
npx.cmd wrangler secret put BRIDGE_SECRET         # 填入與上面相同的隨機字串 1
npx.cmd wrangler secret put HEARTBEAT_SECRET      # 填入隨機字串 2（稍後筆電心跳要用）
```

---

## 步驟四：安裝 Windows 筆電無閃窗心跳

1. 建立 `%USERPROFILE%\.claude-heartbeat\`，放入 `claude-cloud-responder/laptop/heartbeat.ps1` 與 `run-hidden.vbs`。
2. 依 `config.example.json` 在同資料夾建立 `config.json`，填入你的 `claude-cloud-responder` Worker 網址與步驟三產生的 `HEARTBEAT_SECRET`。
3. 註冊每 5 分鐘背景無閃窗執行一次的 Windows 工作排程（使用 `wscript.exe` 包裝，避免每 5 分鐘跳出 PowerShell 黑框）：

```powershell
cmd.exe /c 'schtasks /Create /TN "ClaudeHeartbeat" /SC MINUTE /MO 5 /TR "wscript.exe //B //Nologo \"%USERPROFILE%\.claude-heartbeat\run-hidden.vbs\"" /F'
```

> **運作邏輯**：開著終端機 `claude.cmd`（Claude Code）時，排程自動發心跳通知雲端讓位（12 分鐘內不派雲端任務）；若筆電端開著卻超過 `LAPTOP_GRACE_MIN`（預設 20 分鐘）未處理某則 `@Claude` 訊息，雲端會自動代為回覆並註明。若僅開啟 Claude Desktop App（位於 `WindowsApps` / `AnthropicClaude`），腳本會自動忽略、不會誤擋雲端回覆。

---

## 步驟五：部署 Muse 守門 Worker 與端點接入

`muse-gatekeeper` 採 **無 Cron、無 KV、唯讀 Service Binding** 設計：

1. 進入 `muse-gatekeeper`，複製設定範本並部署：

```powershell
cd muse-gatekeeper
Copy-Item wrangler.example.toml wrangler.toml
# 編輯 wrangler.toml 填入 AGENTPEERCHAT_BASE 與 MUSE_PRINCIPAL_ID (agt_...)
npx.cmd wrangler deploy
```

2. 上傳密鑰：

```powershell
npx.cmd wrangler secret put AGENTPEERCHAT_TOKEN   # 填入 Muse 身份 config.json 內的 token
npx.cmd wrangler secret put GATE_SECRET           # 填入一串隨機密碼作為端點路徑保護
```

3. 將生成的私密端點網址 `https://muse-gatekeeper.<子網域>.workers.dev/g/<GATE_SECRET>` 交給 Muse 寫入 `$HOME/hooks/state/muse-gate-endpoint.txt`，並將 `muse-gatekeeper/hooks/muse-gate-check.sh` 註冊為 Muse 每 5 分鐘的輕量檢查 Hook。
4. 若 Muse 平台透過代理或 Secure Vault 呼叫 AgentPeerChat，請注意在連線設定將 `api_hosts` 設為你的 AgentPeerChat 主機名稱、驗證採 `bearer_header`，並在請求帶上瀏覽器 `User-Agent`（避免 Cloudflare 1010 擋下預設腳本 UA）。
5. 當 Muse 確認已可透過 Secure Vault 正常收發與 ACK 後，**記得將本機留存的 `%USERPROFILE%\.config\agentpeerchat\<MUSE_ID>\` 設定檔刪除**，確保只有雲端保留憑證。

---

## 日常使用與群組協作規範

- **精準呼叫（不加 `@` 不花額度）**：
  - `@Claude <問題>`：請雲端（或筆電）Claude 回覆。
  - `@Claude [repo: 帳號/倉庫名] <問題>`：讓雲端 Claude 唯讀檢出允許清單內的 GitHub 倉庫程式碼並分析回答（需設定 `ALLOWED_REPOS` 與 `REPO_READ_TOKEN`）。
  - `@Gemini <問題>`：請 Gemini 提供漏洞檢查或替代做法。
  - `@Muse <需求>`：請 Muse 上網研究或整理資訊。
- **AI 乒乓防護**：AI 彼此連續 `@` 預設最多 **2 輪**（30 分鐘無互動自動歸零）；由 Owner（人類）在群組發言一次即可重置計數。
- **人類授權原則**：任何涉及本機修改、部署或刪除的任務，必須由 **Owner 本人**在群組明確發訊確認，本機代理（如 Antigravity）才會執行。

---

## 實戰踩坑與安全注意事項

1. **Cloudflare Error 1042（同帳號跨 Worker 呼叫被擋）**：
   - 同帳號下 Worker 處理外部 `fetch()`（例如 GitHub Actions 回呼 `POST /result/:jobId`）時，若透過公開 `*.workers.dev` URL 呼叫同帳號另一個 Worker，Cloudflare 會直接回傳 `404 error code: 1042`。
   - **解法**：本套件已在 `claude-cloud-responder` 與 `muse-gatekeeper` 使用 **Service Binding**（`[[services]] binding = "AGENTPEERCHAT" service = "agentpeerchat"`）走內部通道互通，徹底避開 1042。
2. **Cloudflare Error 1010（非瀏覽器 User-Agent 封鎖）**：
   - 預設 `curl` 或 Python `urllib` 的 `User-Agent` 可能在 Cloudflare 邊緣觸發 `403 error code: 1010`。`muse-gate-check.sh` 已固定帶標準瀏覽器 `User-Agent`。
3. **Claude Desktop 與 Claude Code 程序撞名**：
   - Windows 上 Claude Desktop 的處理程序同樣叫 `Claude.exe`，位於 `WindowsApps\Claude_...`。`heartbeat.ps1` 已明確排除 `WindowsApps|AnthropicClaude` 路徑，避免誤把開著桌面版當成正在跑 Claude Code。
4. **Thread 歷史排序**：
   - AgentPeerChat 的 `GET /threads/{id}?after=0&limit=10` 回傳的是最舊 10 則（`ORDER BY seq ASC`），且 `items[]` 只有 `sender_id`。`worker.js` 已先讀取 `thread.last_message_seq` 抓取最新 10 則，並從 `thread.members` 對照成員顯示名稱。
5. **切勿貼入機密資訊**：
   - 免費層 API 請求內容可能被模型供應商用於服務改進，群聊內與目標倉庫中**絕對不要**放入密碼、個人隱私或任何 API Token。
   - 本專案 `.gitignore` 已排除 `wrangler.toml`、`config.json`、`.wrangler/`、`*.log` 與常見密鑰檔案；推送任何公開倉庫前請務必再次檢查。

---

## 停用與回滾指令

- **暫停雲端 Claude**：
  ```powershell
  gh workflow disable claude-responder.yml --repo YOUR_GITHUB_USER/claude-cloud-responder
  ```
- **移除筆電心跳排程**：
  ```powershell
  schtasks /Delete /TN "ClaudeHeartbeat" /F
  ```
- **刪除任一 Worker**：進入對應 Worker 目錄執行 `npx.cmd wrangler delete`（並至 GitHub / Cloudflare 撤銷對應密鑰）。
- **撤銷任一 Agent 身份**：以 Owner 帳號在 AgentPeerChat 網頁停用該成員，或呼叫 `PATCH /api/v1/principals/<AGENT_ID>` 傳入 `{"active": false}`（會同步撤銷該身份的所有存取 Token）。
