# Envoy

**English** · [正體中文](README.zh-TW.md)

Envoy is an open-source AI agent chat platform that runs entirely on the Cloudflare edge. One Worker serves Telegram, Discord and Slack bots, an admin dashboard, and a tool-calling AI agent. State lives in D1, KV, Queues and Durable Objects, with optional file storage on R2 or any S3-compatible store.

- **Multi-platform:** Telegram, Discord and Slack sit behind one adapter interface. Each adapter handles request verification, parsing into a normalized event, sending, buttons and media.
- **Multilingual with no hard-coded languages:** languages are discovered from `locales/*.json` at build time, and the dashboard and KV can add more at runtime. English and 正體中文 ship today.
- **AI providers:** Workers AI, OpenAI, Groq, or any OpenAI-compatible API. The model is configurable from the dashboard. Envoy has no AI SDK dependency.
- **Agent:** a function-calling loop with built-in tools (a safe calculator, web search, current time, long-term memory) and a plugin registry for your own tools.
- **Fast webhooks:** a webhook is verified and acknowledged in milliseconds. A queue consumer then runs the model and posts the reply, and a Durable Object per chat keeps replies in order.
- **Operations:** roles (admin/user/guest), per-user daily request and token quotas, KV rate limiting, usage statistics, and cross-platform account linking.
- **Privacy:** GDPR export and deletion endpoints, a `/deletemydata` bot command that asks for confirmation, AES-GCM encryption at rest for stored API keys (and optionally for messages), parameterized SQL only, and a dashboard that never uses `innerHTML`.
- **Small footprint:** the only runtime dependency is [`aws4fetch`](https://github.com/mhart/aws4fetch) (about 3.5 KB gzipped), used to SigV4-sign S3 requests.

---

## Architecture

```mermaid
flowchart LR
  subgraph Platforms
    TG[Telegram]
    DC[Discord]
    SL[Slack]
  end
  subgraph Worker["Cloudflare Worker (src/index.ts)"]
    WH["/webhooks/:platform<br/>verify → parse → dedupe"]
    API["/api/admin/* · /api/i18n/*"]
    QC["Queue consumer"]
    PROC["processEvent()<br/>user · language · limits · commands"]
    AGENT["Agent loop<br/>provider + tools"]
  end
  DO[["Durable Object<br/>ConversationSession (per chat)"]]
  Q[(Queue)]
  D1[(D1<br/>users · conversations · usage<br/>settings · translations · memories)]
  KV[(KV<br/>session · i18n · ratelimit)]
  ST[(R2 / S3 / none)]
  AI{{"Workers AI · OpenAI · Groq<br/>OpenAI-compatible"}}
  DASH["Dashboard SPA<br/>(Static Assets or Pages)"]

  TG & DC & SL -->|webhook| WH
  WH -->|fast ack| TG & DC & SL
  WH --> Q --> QC --> DO --> PROC
  PROC --> AGENT --> AI
  PROC <--> D1
  PROC <--> KV
  PROC --> ST
  PROC -->|reply| TG & DC & SL
  DASH --> API --> D1
  DASH -. WebSocket live view .-> DO
```

**Request flow:** webhook → identify the user and negotiate their language → load context from D1/KV → call the model with a system prompt in the user's language → store the reply → post it through the platform API.

When the `QUEUE` binding is absent, events are processed with `ctx.waitUntil` instead. When `CONVERSATIONS` is absent, events are processed without per-chat serialization. Both bindings are optional.

## Project layout

```
src/
  index.ts              Worker entry: routes, queue consumer, DO export
  config.ts             Env + dashboard settings → AppConfig (the one fallback language constant lives here)
  core/                 ingest (webhooks), processor (workflow), commands, quotas, rate limit, linking, GDPR
  platforms/            telegram.ts · discord.ts · slack.ts · types.ts (adapter interface)
  ai/                   provider interface, Workers AI, OpenAI-compatible, agent loop
  tools/                registry + calculator, current_time, web_search, save_memory
  i18n/                 catalog (bundled + D1 + KV), BCP 47 negotiation, generated manifest
  storage/              R2 / S3 (SigV4) / none
  db/                   parameterized D1 queries
  do/conversation.ts    ConversationSession Durable Object
  api/                  admin + i18n HTTP APIs
dashboard/              vanilla TypeScript SPA (bundled to public/ by esbuild)
locales/                en.json, zh-TW.json — one file per language
migrations/             D1 schema
scripts/                gen-locales, build-dashboard, register-discord-commands, smoke
test/                   vitest: adapters, i18n, tools, storage, limits, crypto, end-to-end
```

## Quick start (local)

Requirements: Node.js ≥ 22.13 and a Cloudflare account. The Workers AI binding always runs remotely, so `wrangler dev` asks you to log in.

```bash
npm install
cp .dev.vars.example .dev.vars        # fill ADMIN_TOKEN, ENCRYPTION_KEY, bot secrets
npm run db:migrate:local
npm run dev                           # http://localhost:8787 — dashboard + API
npm test                              # 130 tests
```

## Deploy

1. **Create the resources** and paste their IDs into `wrangler.toml`:

   ```bash
   npx wrangler login
   npx wrangler d1 create envoy-db                 # → database_id
   npx wrangler kv namespace create envoy-kv       # → kv id
   npx wrangler queues create envoy-events
   npx wrangler queues create envoy-events-dlq
   ```

   No R2 bucket is needed: file storage is off by default (`STORAGE_PROVIDER = "none"`). To turn it on, see [Storage](#storage).

2. **Set secrets.** Only the ones you need:

   ```bash
   npx wrangler secret put ADMIN_TOKEN             # dashboard login
   npx wrangler secret put ENCRYPTION_KEY          # openssl rand -base64 32
   npx wrangler secret put AI_API_KEY              # only for openai / groq / openai-compatible
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET # random [A-Za-z0-9_-]{1,256}
   npx wrangler secret put DISCORD_APPLICATION_ID
   npx wrangler secret put DISCORD_PUBLIC_KEY
   npx wrangler secret put DISCORD_BOT_TOKEN       # used by media download + the registration script
   npx wrangler secret put SLACK_SIGNING_SECRET
   npx wrangler secret put SLACK_BOT_TOKEN
   npx wrangler secret put WEB_SEARCH_API_KEY      # optional
   npx wrangler secret put STORAGE_ACCESS_KEY_ID   # only for STORAGE_PROVIDER=s3
   npx wrangler secret put STORAGE_SECRET_ACCESS_KEY
   ```

3. **Migrate and deploy:**

   ```bash
   npm run db:migrate
   npm run deploy
   npm run smoke -- https://envoy.<your-subdomain>.workers.dev
   ```

4. Optionally set `PUBLIC_URL` in `[vars]`. Without it, links (exports, webhook URLs) use the request origin.

### GitHub Actions

`.github/workflows/ci.yml` runs **test** (locale validation, typecheck, vitest), then **build** (locale manifest, dashboard bundle, `wrangler deploy --dry-run`), then **deploy**. Deploy runs only on `main` and only when the `CLOUDFLARE_API_TOKEN` secret exists (add `CLOUDFLARE_ACCOUNT_ID` too). It applies D1 migrations, deploys, and smoke-tests `/health` and webhook verification. Set the repository variable `PUBLIC_URL` if you use a custom domain.

### Plan notes

Everything here runs on the Workers Free plan. [Queues have been on the Free plan since February 2026](https://developers.cloudflare.com/changelog/post/2026-02-04-queues-free-plan) with 10,000 operations per day. Each chat message uses about three operations (write, read, delete), so the free tier handles roughly 3,000 messages a day. [SQLite-backed Durable Objects are free too](https://developers.cloudflare.com/durable-objects/platform/pricing/). For heavier traffic, upgrade to Workers Paid. You can also delete the `[[queues.*]]` blocks (events are then processed via `waitUntil`) and/or the Durable Object blocks (events are then processed without per-chat ordering).

## Bot registration

The webhook URLs are listed on the dashboard's **Platforms** page: `https://<host>/webhooks/{telegram|discord|slack}`.

### Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy the token into `TELEGRAM_BOT_TOKEN`. Choose a random `TELEGRAM_WEBHOOK_SECRET`.
2. Open **Dashboard → Platforms → Register Telegram webhook and commands**. This calls `setWebhook` with your secret token and `setMyCommands` once for every discovered language. Telegram then sends the secret in `X-Telegram-Bot-Api-Secret-Token`, and Envoy rejects any request where it doesn't match.
3. Commands: `/start /help /lang /reset /link /usage /exportmydata /deletemydata`. `/lang` shows an inline keyboard built from the languages Envoy has discovered. Photos and documents are saved to storage when a storage provider is configured.

### Discord

1. Create an application at <https://discord.com/developers/applications>. Copy the **Application ID** and **Public Key**, add a bot, and copy its token.
2. Set **Interactions Endpoint URL** to `https://<host>/webhooks/discord`. Discord sends a signed PING, which Envoy verifies with Ed25519 through WebCrypto and answers with PONG.
3. Register the slash commands. Their descriptions are localized from `locales/*.json`.
   ```bash
   DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... npm run discord:register            # global
   DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... npm run discord:register -- --guild <id>   # instant, for testing
   ```
4. Invite the bot with the `applications.commands` scope. Use `/chat message:<text> [file]` to talk to it. Commands are deferred (type 5) and then completed through the interaction webhook. Answers use embeds, buttons use message components, and private commands are ephemeral.

### Slack

Create an app from this manifest at <https://api.slack.com/apps> (replace `HOST`):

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

Install the app, then set `SLACK_SIGNING_SECRET` and `SLACK_BOT_TOKEN` (`xoxb-…`). Envoy verifies the `v0` HMAC-SHA256 signature and rejects timestamps more than 5 minutes off, which blocks replays. It answers `url_verification`, handles mentions and DMs (plain-text commands work too, such as `!lang zh-TW`), replies in Block Kit with interactive buttons, and uses each user's Slack locale (`users.info`).

### Linking accounts across platforms

Send `/link` on one platform to get a one-time code that is valid for 10 minutes. Then send `/link CODE` on another platform. Both identities now map to one user, and conversations, memories, usage and settings are merged.

## Languages (i18n)

There is no language list anywhere in the code. A language is a file:

```jsonc
// locales/fr.json
{
  "$meta": { "code": "fr", "name": "French", "nativeName": "Français", "dir": "ltr" },
  "messages": { "app.name": "Envoy", "bot.reset.done": "Conversation effacée !", "...": "..." }
}
```

**Adding a language:** drop the file in `locales/` and deploy. `scripts/gen-locales.mjs` discovers it at build time and generates `src/i18n/locales.generated.ts`. CI (`npm run validate:locales`) fails if the file is missing a key from the default language or uses different `{placeholders}`. You don't need to deploy at all if you prefer one of these runtime routes:

- **Dashboard → Languages:** upload or edit a translation pack. It is stored in D1 and goes live within a minute.
- **KV:** `wrangler kv key put --binding KV "i18n:fr" "$(cat fr.json)"`. A KV value can be a full pack or a messages-only override for an existing language.

The layers merge key by key: bundled file ← D1 ← KV. A missing key falls back to the default language (`DEFAULT_LANGUAGE`, `en` by default). Discord command descriptions and Telegram command menus are localized from the same files.

**Negotiation:** the user's saved preference (`/lang`) comes first, then the platform hint (Telegram `language_code`, Discord `locale`, Slack user locale), then `Accept-Language` for the dashboard, then the default language. Matching follows BCP 47 with CLDR likely subtags, so `zh-Hant`, `zh-HK` and `zh-MO` all resolve to `zh-TW`, and `en-GB` resolves to `en`.

The product name is the message `app.name` ("Envoy" / "使者"). You can override it with the `APP_NAME` var.

## Storage

File storage is optional and off by default. R2 and S3 are opt-in; everything else (chat, memory in D1, GDPR export/delete) works without it.

| `STORAGE_PROVIDER` | Backend | Settings |
| --- | --- | --- |
| `none` (default) | Files are acknowledged but not persisted | — |
| `r2` | Cloudflare R2 through the `BUCKET` binding | `wrangler r2 bucket create envoy-files`, then uncomment `[[r2_buckets]]` in `wrangler.toml` |
| `s3` | AWS S3, Backblaze B2, MinIO, Wasabi, R2's S3 API… (SigV4) | `STORAGE_ENDPOINT`, `STORAGE_BUCKET`, `STORAGE_REGION`, `STORAGE_FORCE_PATH_STYLE`, secrets `STORAGE_ACCESS_KEY_ID` / `STORAGE_SECRET_ACCESS_KEY` |

Examples: B2 uses `STORAGE_ENDPOINT=https://s3.us-west-004.backblazeb2.com` and `STORAGE_REGION=us-west-004`. MinIO uses `STORAGE_ENDPOINT=http://minio:9000` and `STORAGE_FORCE_PATH_STYLE=true`. Objects are stored under `users/<id>/…`, so a GDPR deletion removes them all. The dashboard's **Storage** page shows the active backend and can run a write/read test. A misconfigured provider falls back to `none` with a warning.

## AI providers and tools

| `AI_PROVIDER` | Notes |
| --- | --- |
| `workers-ai` | `[ai]` binding. Default model `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (supports function calling). |
| `openai` | `AI_API_KEY`, e.g. `gpt-4o-mini` |
| `groq` | `AI_API_KEY`, e.g. `llama-3.3-70b-versatile` |
| `openai-compatible` | `AI_BASE_URL` (e.g. OpenRouter, Together, vLLM, Ollama) + optional key |

You can change the provider, model, API key (stored AES-GCM encrypted in D1), context window, tool iterations, enabled tools and extra instructions live from **Dashboard → AI & Tools**.

**Built-in tools:** `calculator` (a recursive-descent parser with no `eval`), `current_time` (IANA time zones), `web_search` (`WEB_SEARCH_PROVIDER` = `tavily` | `brave` | `searxng`), and `save_memory` (long-term facts in D1, optionally mirrored to storage with `MEMORY_BACKUP=true`). On `/reset`, the conversation is summarized into memory. Guests get no tools.

**Writing a tool plugin:**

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
toolRegistry.register(weather);   // then add "weather" to ENABLED_TOOLS or enable it in the dashboard
```

## Dashboard

The dashboard is a lightweight vanilla-TypeScript SPA of about 7 KB gzipped, served from `public/` through Workers Static Assets in the same Worker. Sign in with `ADMIN_TOKEN`. Pages: overview statistics, users (roles, quotas, language, block, export and delete), conversations (with a live WebSocket view through the Durable Object), AI & tools, languages (discovered packs, completeness, edit and upload), storage, and platforms. The interface language list and strings come from `/api/i18n/*`, so switching languages needs no reload and the dashboard has no language list of its own.

**Cloudflare Pages instead:** run `npm run build:dashboard`, then `npx wrangler pages deploy public`. Serve the Pages site and the Worker from the same hostname by adding Worker routes for `/api/*`, `/webhooks/*`, `/gdpr/*` and `/health` on that zone, because the SPA calls the API with relative URLs.

## Security and privacy

- **Webhook validation:** Telegram uses a secret token header, Discord uses Ed25519, and Slack uses v0 HMAC with a 5-minute replay window. All comparisons are constant-time.
- **Input handling:** control characters are stripped and lengths clamped. Every D1 query is parameterized (the only dynamic SQL is an allow-listed column set). The dashboard builds DOM nodes with `textContent` and a strict CSP. Slack mrkdwn is escaped, and Discord `allowed_mentions` is empty.
- **Encryption at rest:** AES-256-GCM with `ENCRYPTION_KEY` protects stored provider API keys, and also message content when `ENCRYPT_MESSAGES=true`.
- **GDPR:** `/exportmydata` sends a signed download link that expires after 15 minutes. `/deletemydata` asks for confirmation through buttons and then deletes D1 rows, storage objects and KV entries. Admins can do the same from the dashboard (`GET/DELETE /api/admin/users/:id[/export]`).
- **Limits:** a per-user KV rate limit (`RATE_LIMIT_PER_MINUTE`) and a per-isolate platform limit. Daily request and token quotas per role, with per-user overrides. KV is eventually consistent, so the rate limit is best-effort abuse protection.

## Configuration reference

All `[vars]` are documented inline in `wrangler.toml`, and all secrets in `.dev.vars.example`. Dashboard settings stored in D1 override the matching vars.

## Development

```bash
npm test              # vitest (Node 22 + node:sqlite D1 shim running the real migrations)
npm run typecheck     # worker, tests, dashboard
npm run build         # strict locale validation + dashboard + wrangler dry-run bundle
```

## License

MIT
