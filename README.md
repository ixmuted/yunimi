# Yunimi

A Discord AI bot built with TypeScript (ESM), Node.js `>=24.17.0`, `@google/genai` (`v1beta` Interactions + Decisions API), Discord.js v14, and MongoDB Atlas — engineered to run reliably under a **300 MB V8 heap cap** (`--max-old-space-size=300 --expose-gc`) for **10,000+ users** and **1,000+ live concurrent users**.

---

## Architecture Overview

Yunimi follows a strict **Hexagonal (Ports & Adapters)** layout:
- `src/core/` has **zero** imports from `discord.js`, `mongodb`, or `@google/genai`.
- Zero synchronous filesystem calls (`*Sync`) anywhere in `src/`.
- All external services sit behind typed ports in `src/core/ports/` and concrete adapters in `src/adapters/`.

### 1. Multi-Key 3-Tier Gemini Pool & Gemma 4 Fallback
- **2D Failover (Keys × Models):** Configure comma-separated keys in `GEMINI_API_KEYS` (or a single `GEMINI_API_KEY`). Every Gemini adapter (`interactions`, `decisions`, `embedding`, `memory-extractor`) shares one `GeminiKeyPool` that rotates all healthy keys on the current model before stepping down the fallback chain:
  `gemini-4-hydrogen` → `gemma-4-31b-it` → `gemma-4-26b-a4b-it`
- **3-Tier Cooldown & Recovery:**
  - **Tier 1 (Soft / RPM):** `15s → 30s → 60s` exponential backoff with ±20% jitter (honors `Retry-After`) per `(key, model)`.
  - **Tier 2 (Quota / RPD):** `30m` or next `00:00 UTC` cooldown per `(key, model)` with automatic Tier 1→2 escalation after 3 hits in 5 min.
  - **Tier 3 (Quarantine):** `6h` key-wide quarantine with **Half-Open single-probe recovery** (permanent disable for `API_KEY_INVALID`).
- **Low Thinking Everywhere:** Forces `low` on `gemini-4-hydrogen` and translates to `minimal` on Gemma 4 31B/26B, stripping unsupported built-in tools, sanitizing JSON schemas, and removing leaked thought markers.

### 2. Hybrid Decision 1 Routing + Gemini API Tool Retrieval
- **Single-Pass Decision 1 (`gemini-decision-1`, 0 output tokens):** Evaluates safety, prompt injection, URL context, Google Search, `memory_worthy`, `needs_memory_prefetch`, and per-pack tool routing in one forward pass.
- **Native Tool Retrieval (`tool_search` + `defer_loading: true`):** Packs predicted by Decision 1 load eagerly; all other visible packs stay deferred behind server-side `tool_search` on Gemini 4 Hydrogen (schemas are not billed until retrieved, resolved in 1 API call). Gemma 4 fallbacks automatically strip `tool_search`/`defer_loading` and receive only routed tools.

### 3. Six Consolidated Capability Packs
Instead of 26+ individual tool schemas, Yunimi exposes 6 compact packs behind a **5-gate `ToolRegistry` middleware** (visibility, scope, caller perms, bot perms, bounded 2,000-entry LRU rate limit + 6s timeout):
1. **`memory`** (`search`, `save`, `forget`, `social`) — anti-exfiltration lock blocks `memory.search` when `url_context` is active.
2. **`time_schedule`** (`now`, `set_tz`, `msg_time`, `elapsed`, `remind`, `birthday`) — persistent MongoDB `scheduled_reminders` + 30s poller.
3. **`summary`** (`chat`, `url`) — summarizes last 1–100 text messages (uploaded as `.txt` to Gemini Files API), Discord message links (50 above + 50 below), YouTube videos, or website URLs.
4. **`discord_msg`** (`edit`, `delete`, `react`, `ignore`) — `author_or_admin` protection on bot message edits/deletes.
5. **`discord_info`** (`user`, `server`, `channel`, `emojis`, `stickers`) — guild-only, verifies `ViewChannel` on both caller and bot.
6. **`media_find`** (`gif`, `sticker`, `meme`) — GIPHY PG-13 + SFW `meme-api.com`, zero base64 heap buffering via request-scoped `ToolSideEffectCollector`.

### 4. Memory v2.1 (24 MB Hard Cap, OFF by Default)
- **L0–L2 Hierarchy:** L0 User Profile + Bot Relationship + Server Card + live member roles + social edges + 10-day **Episodic Summaries** (`memory_episodes`) injected in `system_instruction`; L1/L2 delta facts injected on the current turn only.
- **Matryoshka 768-d Embeddings (`gemini-embedding-2`):** 256-d coarse → 768-d fine int8 RAM ranker + cooperative 256-d int8 **K-means++ centroid index** (for 64+ facts) + MongoDB Atlas `$vectorSearch` (`quantization: "scalar"`) L2 fallback + `queryEmbedding` LRU + lazy BM25-lite lexical timeout fallback.
- **3-Tier RSS Watchdog + Event-Loop Lag Guard:**
  - `warn` (260 MB) sheds social/guild caches; `high` (285 MB) shrinks `hotIndex` 50% while keeping L0; `critical` (300 MB) shrinks L0 to 25% so hot users never trigger a cold-start storm.
  - `monitorEventLoopDelay()` degrades gracefully when `p99 > 80ms` and recovers below `40ms`.
- **Zero-Loss Graceful Shutdown:** `MemorySessionBatcher` caps buckets at 2,000, runs a 3-worker extraction semaphore, races `stop(4000)` against a 4s deadline, and bulk-spills unfinished turns into MongoDB `memory_queue`.

---

## Slash Commands

| Command | Description |
| :--- | :--- |
| `/ask` | Ask Yunimi a question directly (supports attachments on Owner Server). |
| `/summary` | Neutral structured summary of the last 1–100 text messages (`.txt` upload), a Discord message link (50 above & below), a YouTube video, or a webpage. |
| `/memory` | View, search, export, forget, reset relationship, or wipe personal memory. |
| `/server-memory` | Admin controls for server memory, shared facts, and social graph. |
| `/settings` | User and server preferences (memory opt-in, response format, allowed channels). |
| `/timezone` | Set your IANA timezone (e.g., `Asia/Kolkata`, `UTC`). |

---

## Setup & Deployment

```bash
npm install
cp .env.example .env
# Fill in DISCORD_TOKEN, DISCORD_CLIENT_ID, OWNER_GUILD_ID, MONGO_URI, GEMINI_API_KEYS
npm run setup-indexes
npm run register-commands
npm run build
npm start
```

### Scripts
- `npm run dev` — Run in development with `tsx`.
- `npm run build` — Compile TypeScript (`tsc`).
- `npm test` — Run Vitest unit test suites (`yunimi.test.ts`, `tools-and-keypool.test.ts`, `memory-v2-scale.test.ts`).
- `npm run setup-indexes` — Create all MongoDB operational, TTL, episodic, reminder, and Atlas Vector Search indexes.
- `npm run register-commands` — Register global Discord slash commands.
