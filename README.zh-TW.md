# Envoy 使者

[English](README.md) · **正體中文**

Envoy（使者）是一個完全運行在 Cloudflare 邊緣網路上的開源 AI 代理聊天平台：一個 Worker 同時提供 Telegram、Discord、Slack 機器人、管理後台，以及具備工具呼叫能力的 AI 代理；資料存放於 D1、KV、Queues 與 Durable Objects；檔案儲存為選用，可使用 R2 或任何 S3 相容儲存。

- **多平台**：Telegram、Discord、Slack 共用統一的轉接器介面（驗證、解析為標準化事件、傳送、按鈕、媒體）。
- **多語系、零寫死語言**：語言由 `locales/*.json` 於建置時自動探索，並可在執行期透過管理後台或 KV 新增。目前內建 English 與正體中文。
- **AI 供應商**：Workers AI、OpenAI、Groq，或任何 OpenAI 相容 API；模型可於後台設定。不依賴任何 AI SDK。
- **代理**：函式呼叫迴圈，內建工具（安全計算機、網路搜尋、目前時間、長期記憶）與外掛式工具註冊介面。
- **Webhook 快速回應**：毫秒級驗證並回應平台，再由佇列消費者執行模型並回覆；每個聊天室一個 Durable Object，確保回覆順序。
- **營運功能**：角色（admin／user／guest）、每位使用者每日請求與 Token 上限、KV 速率限制、用量統計、跨平台帳號連結。
- **隱私**：GDPR 匯出／刪除端點、需確認的 `/deletemydata` 指令、以 AES-GCM 加密儲存的 API 金鑰（訊息內容可選擇加密）、只使用參數化 SQL、後台完全不使用 `innerHTML`。
- **輕量**：唯一的執行期相依套件是 [`aws4fetch`](https://github.com/mhart/aws4fetch)（gzip 後約 3.5 KB），用於 S3 的 SigV4 簽章。

---

## 架構

```mermaid
flowchart LR
  subgraph 平台
    TG[Telegram]
    DC[Discord]
    SL[Slack]
  end
  subgraph Worker["Cloudflare Worker（src/index.ts）"]
    WH["/webhooks/:platform<br/>驗證 → 解析 → 去重"]
    API["/api/admin/* · /api/i18n/*"]
    QC["佇列消費者"]
    PROC["processEvent()<br/>使用者・語言・限制・指令"]
    AGENT["代理迴圈<br/>供應商 + 工具"]
  end
  DO[["Durable Object<br/>ConversationSession（每個聊天室）"]]
  Q[(Queue)]
  D1[(D1<br/>users · conversations · usage<br/>settings · translations · memories)]
  KV[(KV<br/>session · i18n · ratelimit)]
  ST[(R2 / S3 / none)]
  AI{{"Workers AI · OpenAI · Groq<br/>OpenAI 相容"}}
  DASH["管理後台 SPA<br/>（Static Assets 或 Pages）"]

  TG & DC & SL -->|webhook| WH
  WH -->|快速回應| TG & DC & SL
  WH --> Q --> QC --> DO --> PROC
  PROC --> AGENT --> AI
  PROC <--> D1
  PROC <--> KV
  PROC --> ST
  PROC -->|回覆| TG & DC & SL
  DASH --> API --> D1
  DASH -. WebSocket 即時檢視 .-> DO
```

**處理流程**：webhook → 識別使用者與協商語言 → 從 D1／KV 載入上下文 → 以使用者語言的系統指示呼叫模型 → 儲存回覆 → 透過平台 API 送出。

未綁定 `QUEUE` 時改用 `ctx.waitUntil` 處理；未綁定 `CONVERSATIONS` 時則不做每個聊天室的序列化。兩者皆為選用。

## 專案結構

```
src/
  index.ts              Worker 進入點：路由、佇列消費者、匯出 DO
  config.ts             環境變數 + 後台設定 → AppConfig（唯一的預設語言常數在此）
  core/                 ingest（webhook）、processor（流程）、指令、配額、速率限制、帳號連結、GDPR
  platforms/            telegram.ts · discord.ts · slack.ts · types.ts（轉接器介面）
  ai/                   供應商介面、Workers AI、OpenAI 相容、代理迴圈
  tools/                註冊表 + calculator、current_time、web_search、save_memory
  i18n/                 語系目錄（內建 + D1 + KV）、BCP 47 協商、自動產生的清單
  storage/              R2 / S3（SigV4）/ none
  db/                   參數化 D1 查詢
  do/conversation.ts    ConversationSession Durable Object
  api/                  管理與 i18n HTTP API
dashboard/              原生 TypeScript SPA（由 esbuild 打包至 public/）
locales/                en.json、zh-TW.json —— 每個語言一個檔案
migrations/             D1 資料表結構
scripts/                gen-locales、build-dashboard、register-discord-commands、smoke
test/                   vitest：轉接器、i18n、工具、儲存、限制、加密、端對端
```

## 本機快速開始

需求：Node.js ≥ 22.13、Cloudflare 帳號（Workers AI 綁定一律在遠端執行，`wrangler dev` 會要求登入）。

```bash
npm install
cp .dev.vars.example .dev.vars        # 填入 ADMIN_TOKEN、ENCRYPTION_KEY、機器人 secret
npm run db:migrate:local
npm run dev                           # http://localhost:8787 —— 管理後台 + API
npm test                              # 130 項測試
```

## 部署

1. **建立資源**，並將 ID 貼到 `wrangler.toml`：

   ```bash
   npx wrangler login
   npx wrangler d1 create envoy-db                 # → database_id
   npx wrangler kv namespace create envoy-kv       # → kv id
   npx wrangler queues create envoy-events
   npx wrangler queues create envoy-events-dlq
   ```

   不需要 R2 bucket：檔案儲存預設關閉（`STORAGE_PROVIDER = "none"`）。如需啟用，請見〈儲存空間〉一節。

2. **設定 secret**（只需設定會用到的）：

   ```bash
   npx wrangler secret put ADMIN_TOKEN             # 管理後台登入
   npx wrangler secret put ENCRYPTION_KEY          # openssl rand -base64 32
   npx wrangler secret put AI_API_KEY              # 僅 openai / groq / openai-compatible 需要
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET # 隨機字串 [A-Za-z0-9_-]{1,256}
   npx wrangler secret put DISCORD_APPLICATION_ID
   npx wrangler secret put DISCORD_PUBLIC_KEY
   npx wrangler secret put DISCORD_BOT_TOKEN       # 媒體下載與指令註冊腳本使用
   npx wrangler secret put SLACK_SIGNING_SECRET
   npx wrangler secret put SLACK_BOT_TOKEN
   npx wrangler secret put WEB_SEARCH_API_KEY      # 選用
   npx wrangler secret put STORAGE_ACCESS_KEY_ID   # 僅 STORAGE_PROVIDER=s3 需要
   npx wrangler secret put STORAGE_SECRET_ACCESS_KEY
   ```

3. **遷移資料庫並部署**：

   ```bash
   npm run db:migrate
   npm run deploy
   npm run smoke -- https://envoy.<你的子網域>.workers.dev
   ```

4. 可選：在 `[vars]` 設定 `PUBLIC_URL`（否則連結會使用請求來源網址）。

### GitHub Actions

`.github/workflows/ci.yml`：**test**（語系檔驗證、型別檢查、vitest）→ **build**（語系清單、後台打包、`wrangler deploy --dry-run`）→ **deploy**（僅限 `main`，且只在存在 `CLOUDFLARE_API_TOKEN` secret 時執行；另需 `CLOUDFLARE_ACCOUNT_ID`）：套用 D1 遷移、部署，並對 `/health` 與各平台 webhook 驗證做冒煙測試。若使用自訂網域，請設定儲存庫變數 `PUBLIC_URL`。

### 方案說明

所有功能都可在 Workers 免費方案上執行：[Queues 自 2026 年 2 月起納入免費方案](https://developers.cloudflare.com/changelog/post/2026-02-04-queues-free-plan)（每日 10,000 次操作；每則聊天訊息約使用 3 次操作——寫入、讀取、刪除——約可支撐每日 3,000 則訊息），[SQLite 型 Durable Objects 也是免費的](https://developers.cloudflare.com/durable-objects/platform/pricing/)。流量更大時請升級 Workers Paid，或移除 `[[queues.*]]` 區塊（改用 `waitUntil`）及／或 Durable Object 區塊（不保證每個聊天室的順序）。

## 機器人註冊

Webhook 網址顯示於後台的「平台」頁面：`https://<主機>/webhooks/{telegram|discord|slack}`。

### Telegram

1. 透過 [@BotFather](https://t.me/BotFather) 建立機器人，將 token 設為 `TELEGRAM_BOT_TOKEN`，並自訂隨機的 `TELEGRAM_WEBHOOK_SECRET`。
2. 進入**後台 → 平台 → 註冊 Telegram webhook 與指令**。這會以你的 secret token 呼叫 `setWebhook`，並為每個已探索到的語言呼叫 `setMyCommands`。之後 Telegram 會在 `X-Telegram-Bot-Api-Secret-Token` 標頭帶上該值，不符者一律拒絕。
3. 指令：`/start /help /lang /reset /link /usage /exportmydata /deletemydata`。`/lang` 會依目前探索到的語言動態產生內嵌鍵盤；照片與文件會存入儲存空間。

### Discord

1. 在 <https://discord.com/developers/applications> 建立應用程式，複製 **Application ID** 與 **Public Key**，新增機器人並取得 token。
2. 將 **Interactions Endpoint URL** 設為 `https://<主機>/webhooks/discord`（Discord 會送出已簽章的 PING；Envoy 以 WebCrypto 進行 Ed25519 驗證並回應 PONG）。
3. 註冊斜線指令（說明文字由 `locales/*.json` 本地化）：
   ```bash
   DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... npm run discord:register            # 全域
   DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... npm run discord:register -- --guild <id>   # 立即生效，適合測試
   ```
4. 以 `applications.commands` scope 邀請機器人。使用 `/chat message:<文字> [file]` 對話。指令會先延遲回應（type 5），再透過互動 webhook 完成；回答以 embed 呈現，按鈕使用 message components，私密指令為僅本人可見。

### Slack

在 <https://api.slack.com/apps> 用以下 manifest 建立 App（將 `HOST` 換成你的主機）：

```yaml
display_information:
  name: Envoy
features:
  app_home:
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
  bot_user:
    display_name: Envoy
    always_online: true
  slash_commands:
    - command: /ask
      url: https://HOST/webhooks/slack
      description: Ask the AI assistant (or: help, lang, reset, link, usage)
      usage_hint: "[message | help | lang <code> | link <code>]"
oauth_config:
  scopes:
    bot: [app_mentions:read, chat:write, commands, im:history, im:read, im:write, users:read, files:read]
settings:
  event_subscriptions:
    request_url: https://HOST/webhooks/slack
    bot_events: [app_mention, message.im]
  interactivity:
    is_enabled: true
    request_url: https://HOST/webhooks/slack
```

安裝後設定 `SLACK_SIGNING_SECRET` 與 `SLACK_BOT_TOKEN`（`xoxb-…`）。Envoy 會驗證 `v0` HMAC-SHA256 簽章並拒絕時間差超過 5 分鐘的請求（防重放）、回應 `url_verification`、處理提及與私訊（也支援純文字指令，例如 `!lang zh-TW`）、以 Block Kit 搭配互動按鈕回覆，並使用使用者的 Slack 語系（`users.info`）。

### 跨平台帳號連結

在一個平台傳送 `/link` 取得一次性連結碼（10 分鐘內有效），再到另一個平台傳送 `/link 連結碼`。兩個身分會對應到同一位使用者，對話、記憶、用量與設定都會合併。

## 語言（i18n）

程式碼中沒有任何語言清單。一個語言就是一個檔案：

```jsonc
// locales/fr.json
{
  "$meta": { "code": "fr", "name": "French", "nativeName": "Français", "dir": "ltr" },
  "messages": { "app.name": "Envoy", "bot.reset.done": "Conversation effacée !", "...": "..." }
}
```

**新增語言**：把檔案放進 `locales/` 再部署即可。`scripts/gen-locales.mjs` 會在建置時探索並產生 `src/i18n/locales.generated.ts`；若檔案缺少預設語言的鍵值或 `{佔位符}` 不一致，CI（`npm run validate:locales`）會失敗。也可以不重新部署：

- **後台 → 語言**：上傳或編輯翻譯包（存於 D1，一分鐘內生效）。
- **KV**：`wrangler kv key put --binding KV "i18n:fr" "$(cat fr.json)"`（可放完整翻譯包，或只放既有語言的 messages 覆寫）。

各層依鍵值逐一合併：內建檔案 ← D1 ← KV。缺少的鍵值會改用預設語言（`DEFAULT_LANGUAGE`，預設為 `en`）。Discord 指令說明與 Telegram 指令選單也由同一批檔案本地化。

**語言協商順序**：使用者儲存的偏好（`/lang`）→ 平台提示（Telegram `language_code`、Discord `locale`、Slack 使用者語系）→ 後台使用 `Accept-Language` → 預設語言。比對採用 BCP 47 與 CLDR likely subtags：`zh-Hant`、`zh-HK`、`zh-MO` 都會對應到 `zh-TW`；`en-GB` 對應到 `en`。

產品名稱是訊息鍵 `app.name`（"Envoy"／「使者」），可用 `APP_NAME` 變數覆寫。

## 儲存空間

檔案儲存為選用功能，預設關閉；R2 與 S3 都需自行啟用。其餘功能（聊天、D1 中的記憶、GDPR 匯出／刪除）不需要它也能運作。

| `STORAGE_PROVIDER` | 後端 | 設定 |
| --- | --- | --- |
| `none`（預設） | 檔案會被確認接收但不會保存 | — |
| `r2` | Cloudflare R2，透過 `BUCKET` 綁定 | 先執行 `wrangler r2 bucket create envoy-files`，再取消 `wrangler.toml` 中 `[[r2_buckets]]` 的註解 |
| `s3` | AWS S3、Backblaze B2、MinIO、Wasabi、R2 的 S3 API…（SigV4） | `STORAGE_ENDPOINT`、`STORAGE_BUCKET`、`STORAGE_REGION`、`STORAGE_FORCE_PATH_STYLE`，secret `STORAGE_ACCESS_KEY_ID`／`STORAGE_SECRET_ACCESS_KEY` |

範例：B2 使用 `STORAGE_ENDPOINT=https://s3.us-west-004.backblazeb2.com`、`STORAGE_REGION=us-west-004`；MinIO 使用 `STORAGE_ENDPOINT=http://minio:9000`、`STORAGE_FORCE_PATH_STYLE=true`。物件存放於 `users/<id>/…` 之下，GDPR 刪除時會一併清除。後台的「儲存空間」頁面會顯示目前使用的後端，並可執行寫入／讀取測試。設定錯誤時會自動退回 `none` 並記錄警告。

## AI 供應商與工具

| `AI_PROVIDER` | 說明 |
| --- | --- |
| `workers-ai` | `[ai]` 綁定；預設模型 `@cf/meta/llama-3.3-70b-instruct-fp8-fast`（支援函式呼叫） |
| `openai` | `AI_API_KEY`，例如 `gpt-4o-mini` |
| `groq` | `AI_API_KEY`，例如 `llama-3.3-70b-versatile` |
| `openai-compatible` | `AI_BASE_URL`（例如 OpenRouter、Together、vLLM、Ollama）+ 選用金鑰 |

供應商、模型、API 金鑰（以 AES-GCM 加密存於 D1）、上下文視窗、工具呼叫次數、啟用的工具與額外指示，都能在**後台 → AI 與工具**即時修改。

**內建工具**：`calculator`（遞迴下降解析器，不使用 `eval`）、`current_time`（IANA 時區）、`web_search`（`WEB_SEARCH_PROVIDER` = `tavily` | `brave` | `searxng`）、`save_memory`（長期記憶存於 D1；`MEMORY_BACKUP=true` 時同步備份到儲存空間）。執行 `/reset` 時會將對話摘要存為記憶。訪客角色不提供工具。

**撰寫工具外掛**：

```ts
import { toolRegistry, type Tool } from './src/tools';

const weather: Tool = {
  name: 'weather',
  description: 'Current weather for a city',
  parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  isAvailable: (ctx) => !!ctx.env.WEATHER_KEY,
  async run({ city }, ctx) {
    const r = await ctx.fetch(`https://api.example.com/weather?q=${encodeURIComponent(String(city))}`);
    return r.json();
  },
};
toolRegistry.register(weather);   // 再將 "weather" 加入 ENABLED_TOOLS 或在後台啟用
```

## 管理後台

輕量的原生 TypeScript SPA（gzip 後約 7 KB），從 `public/` 經由同一個 Worker 的 Workers Static Assets 提供。以 `ADMIN_TOKEN` 登入。頁面包含：總覽統計、使用者（角色、配額、語言、停用、匯出、刪除）、對話（透過 Durable Object 的 WebSocket 即時檢視）、AI 與工具、語言（已探索的翻譯包、完成度、編輯／上傳）、儲存空間、平台。介面語言清單與字串都來自 `/api/i18n/*`，切換語言不需重新整理，後台本身也沒有任何語言清單。

**改用 Cloudflare Pages**：執行 `npm run build:dashboard` 後 `npx wrangler pages deploy public`。由於 SPA 以相對路徑呼叫 API，請讓 Pages 與 Worker 使用同一個主機名稱：在該 zone 為 `/api/*`、`/webhooks/*`、`/gdpr/*`、`/health` 加上 Worker 路由。

## 安全與隱私

- **Webhook 驗證**：Telegram 使用 secret token 標頭、Discord 使用 Ed25519、Slack 使用 v0 HMAC 並設 5 分鐘重放視窗；所有比對皆為固定時間。
- **輸入處理**：移除控制字元並限制長度；所有 D1 查詢都是參數化（唯一的動態 SQL 是白名單欄位）；後台以 `textContent` 建立 DOM 並採用嚴格 CSP；Slack mrkdwn 會跳脫；Discord `allowed_mentions` 為空。
- **靜態加密**：以 `ENCRYPTION_KEY` 進行 AES-256-GCM 加密，保護儲存的供應商 API 金鑰；設定 `ENCRYPT_MESSAGES=true` 時也會加密訊息內容。
- **GDPR**：`/exportmydata` 會傳送 15 分鐘內有效的簽章下載連結；`/deletemydata` 透過按鈕確認後刪除 D1 資料列、儲存物件與 KV 項目。管理員也能在後台執行相同操作（`GET/DELETE /api/admin/users/:id[/export]`）。
- **限制**：每位使用者的 KV 速率限制（`RATE_LIMIT_PER_MINUTE`）與每個 isolate 的平台限制；依角色設定每日請求／Token 配額，並可針對個別使用者覆寫。KV 為最終一致性，因此速率限制屬於盡力而為的濫用防護。

## 設定參考

所有 `[vars]` 都在 `wrangler.toml` 內附註說明，所有 secret 則列於 `.dev.vars.example`。後台設定（存於 D1）會覆寫對應的變數。

## 開發

```bash
npm test              # vitest（Node 22 + 以 node:sqlite 實作的 D1 模擬，執行真正的遷移檔）
npm run typecheck     # Worker、測試、後台
npm run build         # 嚴格語系驗證 + 後台打包 + wrangler dry-run
```

## 授權

MIT
