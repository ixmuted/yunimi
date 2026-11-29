# Yunimi

Discord AI bot written in TypeScript (strict ESM, Node.js `>= 24.17.0`) backed by Gemini 4, Gemma 4, and MongoDB Atlas Vector Search.

## Stack

- **Runtime:** Node.js `>= 24.17.0` (`--max-old-space-size=300 --expose-gc`)
- **Discord:** `discord.js` v14 + `@discordjs/rest` (Components V2, `messageSnapshots`, cache limits, built-in sweepers, zero-RAM live role extraction)
- **Models (`@google/genai` `v1beta`):**
  - `gemini-4-hydrogen` — primary chat, streaming, tool calling, Owner-Server multimodal (`thinking_level: "low"`)
  - `gemma-4-31b-it` & `gemma-4-26b-a4b-it` — automatic chat + tool-calling fallbacks (and configurable primary chat or background memory extractors) with Gemma-compatible schema sanitization and `thinking_level: "minimal"`
  - `gemini-decision-1` — front-door triage (severe safety, prompt injection, URL/search routing, `memory_worthy`)
  - `gemini-embedding-2` — 768-d Matryoshka embeddings (`outputDimensionality: 768`) + optional Owner-Server File Search
- **Database:** `mongodb` driver + native MongoDB Atlas `$vectorSearch` (`quantization: "scalar"`) + `zod`
- **HTTP:** `fastify` (`GET /health`, `POST /webhooks/gemini`)
- **Logs:** `pino`

## Features

- **10-Message Context + Memory v2 (OFF by Default):** Per-user (`memoryEnabled`) and per-server (`serverMemoryEnabled`) opt-in. When OFF, keeps only the rolling 10-message window (`$slice: -10`).
- **Memory v2 Architecture (24 MB Hard RAM Cap):**
  - **L0 User Profile & Bot Relationship** (`memory_profiles`) + **L1 Hot Facts** (2-stage Matryoshka `256-d` coarse → `768-d` fine int8 cosine + BM25-lite + recency floor `0.30`) + **L2 MongoDB `$vectorSearch`** fallback when L1 score `< 0.55`.
  - **10k+ Server Social & Role Layers:** Shared Server Card (`guild_memory`), zero-RAM live Discord roles + public member facts (`guild_member_profiles`), and canonical user-to-user pair edges (`guild_social_edges`) queried on-demand by pair IDs across `@mentions`, `reply_to`, and the last 10 messages' speakers.
  - **Privacy Lattice & Anti-Exfiltration:** Strict `global` / `guild:X` / `dm` visibility rules, hard-blocked sensitive data patterns, and `search_memory` is disabled whenever `url_context` is active on the same turn.
  - **No Age Expiry:** No TTL on `memory_facts`, `memory_profiles`, `guild_memory`, `guild_member_profiles`, or `guild_social_edges`.
- **Gemma 4 Fallback Chain (`gemini-4-hydrogen` → `gemma-4-31b-it` → `gemma-4-26b-a4b-it`):** Automatically handles Gemma 4's API differences (translates `low` → `minimal` thinking, strips unsupported built-in tools when custom functions are present, sanitizes JSON schemas, strips ghost thought tokens, and retries stateless if cross-model `previous_interaction_id` fails).
- **Tools:** 3 time/timezone tools (`set_timezone`, `get_current_datetime`, `get_message_timestamp`) + 4 server-scoped memory tools (`search_memory`, `save_memory`, `forget_memory`, `get_social_context`).
- **Owner-Server Multimodal Gate:** Native media pass-through and zero-RAM Files API streaming only on `OWNER_GUILD_ID`; all other servers are text-only.
- **Daily Quotas:** 1,000 messages/day per user and per server, resetting automatically at `00:00 UTC`.

## Commands

| Command | Scope | Description |
| :--- | :--- | :--- |
| `/ask <prompt>` | All | Send a prompt directly to Yunimi |
| `/timezone [iana]` | User | View or set your IANA timezone |
| `/settings user` | User | Components V2 panel for timezone, memory opt-in, response format, continuous reply, quota, and wipe controls |
| `/settings server` | Server (`Manage Server`) | Components V2 panel for server override, server memory opt-in, default format, channel filters, and quota |
| `/memory view\|search\|relationship\|forget\|export\|delete-all` | User | Inspect, search, export, or delete your saved memories and bot relationship |
| `/server-memory view\|add\|forget\|clear\|member\|social` | Server (`Manage Server`) | Manage shared server facts, public member notes, and social graph edges |

## Memory & Watchdog Budget

- **V8 Heap:** `300 MB` (`--max-old-space-size=300 --expose-gc`)
- **Memory Subsystem Cap:** `24 MB` total across all 5 byte-bounded LRUs + ingest buffer
- **RSS Watchdog (15s):** Warn at `260 MB` (halves memory LRUs + sweeps Discord caches), critical at `300 MB` (clears memory LRUs, pauses media uploads & memory batcher, triggers GC), recovers below `230 MB`

## Setup

```bash
npm ci
cp .env.example .env
npm run setup-indexes
npm run register-commands
npm run build
npm start
```

## Scripts

```bash
npm run dev           # Watch mode via tsx
npm run typecheck     # tsc --noEmit
npm test              # Vitest suite
npm run smoke-test    # Live API & MongoDB check
```
