# Yunimi

Discord AI bot written in TypeScript (strict ESM, Node.js `>= 24.17.0`) backed by Gemini and MongoDB.

## Stack

- **Runtime:** Node.js `>= 24.17.0` (`--max-old-space-size=480 --expose-gc`)
- **Discord:** `discord.js` v14 + `@discordjs/rest` (Components V2, `messageSnapshots`, cache limits, built-in sweepers)
- **Models (`@google/genai` `v1beta`):**
  - `gemini-4-hydrogen` — chat, streaming, tool calling, Owner-Server multimodal
  - `gemini-decision-1` — front-door triage (severe safety, prompt injection, `thinking_level`, URL/search routing)
  - `gemini-embedding-2` — optional Owner-Server File Search
- **Database:** `mongodb` driver (MongoDB Atlas M0 compatible) + `zod` schema validation
- **HTTP:** `fastify` (`GET /health`, `POST /webhooks/gemini`)
- **Logs:** `pino`

## What It Does

- **Memory:** Keeps the latest 10 messages per channel or DM in MongoDB (`$slice: -10`). No extra memory stores.
- **Custom Tools:** Only 3 timezone/time tools (`set_timezone`, `get_current_datetime`, `get_message_timestamp`).
- **Built-in Tools:** `url_context` (always available when URLs are present) and optional `google_search` (`ENABLE_GOOGLE_SEARCH=true`).
- **Owner-Server Multimodal Gate:** Full media support only in `OWNER_GUILD_ID` (images, GIFs, Tenor/Giphy MP4s, stickers, custom emojis, `.ogg` voice notes, videos, audio, PDFs/Office docs). Zero FFmpeg or `sharp` — files pass through natively or stream to Gemini's Files API. Every other server is text-only.
- **Safety:** Two layers — `gemini-decision-1` blocks severe harm and prompt injections while letting normal swearing and banter through; Gemini's `safety_settings` uses `harassment: block_only_high` and `block_medium_and_above` for hate speech, sexually explicit content, dangerous content, and jailbreaks.
- **Daily Quotas:** 1,000 messages/day per user and per server, keyed by UTC date (`YYYY-MM-DD`) so counters reset at `00:00 UTC` without a midnight cron job.
- **Async Jobs:** Batch API (`generateContent`), Flex Inference (`background: true`), and HMAC-SHA256 verified webhooks (`POST /webhooks/gemini`) with a 5-minute replay window.

## Commands

| Command | Scope | Description |
| :--- | :--- | :--- |
| `/ask <prompt>` | All | Send a prompt directly to Yunimi |
| `/timezone [iana]` | User | View or set your IANA timezone (e.g. `Asia/Kolkata`, `UTC`) |
| `/settings user` | User | Components V2 panel for timezone, response format (`Normal Text` / `Card V2`), continuous reply, daily quota, and clearing DM context |
| `/settings server` | Server (`Manage Server`) | Components V2 panel for server override, default format, allowed channels, continuous channels, server quota, and clearing server context |

You can also mention `@Yunimi`, reply to one of its messages, DM it, or chat in a continuous-reply channel.

## Project Layout

```text
src/
├── main.ts                  # Composition root (boot, wiring, graceful shutdown)
├── config/                  # Env schema, 3-model config, safety settings, limits
├── core/                    # Pure domain logic (zero discord.js / @google/genai / mongodb imports)
│   ├── ports/               # Interfaces for LLM, Decision, Files, Batch, Storage, Transport
│   ├── pipeline/            # MessageOrchestrator, UserQueueService, TriageService
│   ├── conversation/        # PromptAssembler, MediaRouterService
│   ├── settings/            # EffectiveSettingsService (cached user/guild resolver)
│   ├── agent/               # ToolLoopOrchestrator + 3 time tools
│   └── quota/               # DailyQuotaService, RateLimiterService, BudgetGuardService
├── adapters/
│   ├── gemini/              # Interactions, Decisions, Files, File Search, Batch/Flex, Retry/Circuit
│   └── mongo/               # Connection, 6 repositories, 10s batched usage flusher
├── transport/discord/       # Client factory, ingestion, commands, Components V2 UI, stream presenter
├── http/                    # Fastify server (/health, /webhooks/gemini)
├── jobs/                    # 30s AppCleanerJob, 15s MemoryWatchdogJob
└── shared/                  # Logger, errors, LRU cache, date/async/text/Discord/UI helpers
```

## Memory & Rate Limits

- **V8 Heap:** `480 MB` (`--max-old-space-size=480 --expose-gc`)
- **RSS Watchdog (15s):** Warn at `400 MB` (clears non-essential caches + sweeps Discord caches), critical at `450 MB` (pauses Owner-Server media uploads, clears optional caches, triggers GC), recovers below `360 MB`.
- **Discord.js Caches:** Messages capped at 15/channel, users at 300, members at 100/guild; unused managers (presence, voice, reactions, bans, invites, etc.) set to `0` with 3–15 min sweepers.
- **Rate Limits:** 8 msgs/60s per user, 40 msgs/60s per server, max 5 queued messages per user, max 12 concurrent Gemini calls.
- **Owner-Server Media Caps:** 4 files + 5 custom emojis per turn, 15 MB inline / 50 MB Files API, 10 min video (`>= 5 min` uses `agentic` mode), 5 min audio, 10 pages/slice for documents, 5s per-user upload cooldown.

## Setup

1. Install dependencies:
   ```bash
   npm ci
   ```
2. Create `.env` from `.env.example` and fill in your credentials:
   ```bash
   cp .env.example .env
   ```
3. Create MongoDB indexes and TTLs (idempotent):
   ```bash
   npm run setup-indexes
   ```
4. Register Discord slash commands:
   ```bash
   npm run register-commands
   ```
5. Build and run:
   ```bash
   npm run build
   npm start
   ```

## Scripts

```bash
npm run dev           # Watch mode via tsx
npm run typecheck     # tsc --noEmit
npm test              # Run Vitest unit and integration tests
npm run smoke-test    # Live check against MongoDB, Decision 1, and Gemini 4 Hydrogen
```

## Environment Variables

| Variable | Required | Default | Notes |
| :--- | :--- | :--- | :--- |
| `DISCORD_TOKEN` | Yes | — | Discord bot token |
| `DISCORD_CLIENT_ID` | Yes | — | Discord application ID |
| `OWNER_GUILD_ID` | Yes | — | Guild ID allowed to use multimodal media |
| `GEMINI_API_KEY` | Yes | — | Google AI Studio API key |
| `MONGO_URI` | Yes | — | MongoDB connection string |
| `MONGO_DB_NAME` | No | `yunimi` | Database name |
| `PORT` | No | `3000` | Fastify HTTP port (`/health`, `/webhooks/gemini`) |
| `GEMINI_WEBHOOK_SECRET` | No | — | HMAC-SHA256 secret for `POST /webhooks/gemini` |
| `ENABLE_GOOGLE_SEARCH` | No | `false` | Enables Google Search grounding (paid tier) |
| `ENABLE_FILE_SEARCH` | No | `false` | Enables Owner-Server File Search (`gemini-embedding-2`) |
| `FILE_SEARCH_STORE_NAME` | No | — | Gemini File Search store resource name |
| `MONTHLY_BUDGET_USD` | No | `10` | Monthly spend circuit breaker in USD |
| `LOG_LEVEL` | No | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` |

## Deployment (Render)

`render.yaml` is included. Connect the repo in Render, set the secret env vars (`DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `GEMINI_API_KEY`, `MONGO_URI`, `OWNER_GUILD_ID`), and point an uptime monitor at `GET /health`.
