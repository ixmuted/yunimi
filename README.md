<p align="center">
  <img src="public/banner.jpg" alt="Yunimi Banner" width="100%" />
</p>

# Yunimi

[![Node.js](https://img.shields.io/badge/node-%3E%3D24.17.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![CI](https://github.com/ixmuted/yunimi/actions/workflows/ci.yml/badge.svg)](https://github.com/ixmuted/yunimi/actions/workflows/ci.yml)
[![Discord.js](https://img.shields.io/badge/discord.js-v14.28-5865F2?logo=discord&logoColor=white)](https://discord.js.org/)
[![Google GenAI](https://img.shields.io/badge/Google%20GenAI-v3.6-4285F4?logo=google&logoColor=white)](https://aistudio.google.com/)
[![Architecture](https://img.shields.io/badge/architecture-Hexagonal-4B5563)](#1-architectural-overview)

## Introduction

**Yunimi** is a production-grade, memory-augmented conversational AI agent for Discord, engineered in TypeScript (ESM) on top of the Google GenAI SDK (`@google/genai`) and MongoDB Atlas. The system is designed to operate reliably within a constrained single-container memory envelope (**512 MB RAM**, V8 heap capped at `--max-old-space-size=300`) while sustaining **10,000+ registered users** and **1,000+ concurrently active users** without out-of-memory failures or event-loop starvation.

To achieve low-latency responses and predictable operating costs at scale, Yunimi combines four core architectural mechanisms:

1. **Multi-Model Orchestration & 3-Tier Multi-Key Failover**: Routes primary inference to `gemini-4-hydrogen` (leveraging implicit prefix caching on `prompts/system/v1-core.md`) with automatic 2D `Key × Model` failover to hosted Gemma 4 models (`gemma-4-31b-it` and `gemma-4-26b-a4b-it`) across a pooled array of Gemini API keys.
2. **Hybrid Decision 1 Routing & On-Demand Tool Retrieval**: Evaluates every incoming turn through `gemini-decision-1` before generation to enforce safety boundaries, determine memory lookup intent, and activate only the required capability packs—combining native Gemini API [Tool Retrieval](https://aistudio.google.com/docs/tool-retrieval) (`tool_search` / `defer_loading`) with pre-filtered tool loading for Gemma 4 fallbacks.
3. **Bounded Memory v2.1 Engine**: Maintains a 3-tier (L0/L1/L2) semantic, episodic, and social-graph memory store constrained to a strict **24.0 MB in-process RAM budget**, backed by 768-dimensional Matryoshka embeddings, 256-d int8 K-means++ centroid indexing, a privacy lattice, and a 3-tier RSS/event-loop watchdog.
4. **Hexagonal (Ports & Adapters) Architecture**: Isolates core domain orchestration, memory ranking, quota enforcement, and 5-gate tool security middleware from Discord transport, HTTP webhooks, Gemini SDK adapters, and MongoDB persistence.

---

## Table of Contents

- [Introduction](#introduction)
- [1. Architectural Overview](#1-architectural-overview)
- [2. Model Orchestration & 3-Tier Multi-Key Failover](#2-model-orchestration--3-tier-multi-key-failover)
- [3. Hybrid Decision 1 Routing & On-Demand Tool Retrieval](#3-hybrid-decision-1-routing--on-demand-tool-retrieval)
- [4. Capability Packs & 5-Gate Security Middleware](#4-capability-packs--5-gate-security-middleware)
- [5. Memory v2.1 Subsystem](#5-memory-v21-subsystem)
- [6. High-Scale Concurrency & Resource Envelopes](#6-high-scale-concurrency--resource-envelopes)
- [7. Slash Commands Reference](#7-slash-commands-reference)
- [8. Quick Start & Local Development](#8-quick-start--local-development)
- [9. Configuration & Environment Variables](#9-configuration--environment-variables)
- [10. MongoDB Schema, TTL Policies & Vector Search](#10-mongodb-schema-ttl-policies--vector-search)
- [11. Project Directory Structure](#11-project-directory-structure)
- [12. Testing & Continuous Integration](#12-testing--continuous-integration)
- [13. Production Deployment & Observability](#13-production-deployment--observability)
- [14. Security, Privacy & Operational Runbook](#14-security-privacy--operational-runbook)
- [15. Architecture & Contribution Guidelines](#15-architecture--contribution-guidelines)

---

## 1. Architectural Overview

Yunimi enforces a strict **Hexagonal (Ports & Adapters)** boundary layout. All business logic under `src/core/` depends exclusively on TypeScript interfaces defined in `src/core/ports/`. Concrete integrations—Discord Gateway transport (`src/transport/discord/`), Fastify HTTP routes (`src/http/`), Google GenAI adapters (`src/adapters/gemini/`), external media HTTP clients (`src/adapters/http/`), and MongoDB repositories (`src/adapters/mongo/`)—implement those ports and are wired together solely inside the composition root (`src/main.ts`).

### Request Lifecycle

```mermaid
flowchart TD
    A[Discord Gateway / Slash Command] --> B[Ingestion & Normalization\nReply Chain · Mentions · Media Collector]
    B --> C{UserQueue & Rate Limiter\nMax 1,500 Queues · Depth 5}
    C -->|Burst Shed| X[429 / Cooldown Notice]
    C --> D[Triage Service\ngemini-decision-1]
    D -->|Block / Ignore| Y[Silent Drop or Refusal]
    D -->|Allow + Route Intent| E[Memory v2.1 Retrieval\nL0 Hot Index · 256d Centroids · L2 Atlas Vector]
    E --> F[Prompt Assembler\nv1-core.md Cached Prefix + Context + Memory]
    F --> G[ToolLoop Orchestrator\nMax Global Concurrency: 12]
    G --> H[GeminiKeyPool 2D Failover\nKeys 1..N × Primary -> Gemma 4 31B -> Gemma 4 26B]
    H -->|Tool Call| I[5-Gate ToolRegistry\n6 Capability Packs · 6s Timeout]
    I --> G
    H -->|Final Stream| J[Stream Presenter & Citation Formatter]
    J --> K[Discord Reply + Async Memory Ingest Queue]
```

### Core Invariants

- **Zero Unbounded Structures**: Every in-memory map, queue, rate-limiter bucket, and cache is capped by entry count or byte size via custom LRU implementations (`src/shared/lru-cache.ts` and `src/core/memory/memory.caches.ts`).
- **Deterministic Shutdown**: `SIGINT`/`SIGTERM` handlers enforce a 4,000 ms deadline (`SHUTDOWN_FLUSH_BUDGET_MS`) to flush pending memory ingest items to MongoDB (`memory_queue`), persist batched usage counters, and close Discord and MongoDB connections cleanly.
- **Strict Separation of Persona and Infrastructure**: Persona guidelines, tool-usage ethics, and output formatting reside in a single versioned system prompt (`prompts/system/v1-core.md`) loaded once at startup and reused across every turn to maximize Gemini's implicit prefix cache hit rate.

---

## 2. Model Orchestration & 3-Tier Multi-Key Failover

### Model Inventory & Routing Roles

All model identifiers, token budgets, thinking modes, and cost accounting constants are centralized in `src/config/models.config.ts`. Pricing references align with the [Gemini API Pricing](https://aistudio.google.com/docs/pricing) and [Gemma on Gemini API](https://ai.google.dev/gemma/docs/core/gemma_on_gemini_api) documentation.

| Role | Model ID | Thinking Level | Input / Cached / Output (per 1M tokens) | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| **Primary Chat** | `gemini-4-hydrogen` | `low` | `$1.50` / `$0.075` / `$7.50` | Primary conversational inference, native `tool_search`, implicit prefix caching (4,096-token floor). |
| **Fallback #1 / Consolidator** | `gemma-4-31b-it` | `minimal` | `$0.00` (hosted) | First chat fallback when primary quota or keys are exhausted; background memory consolidation. |
| **Fallback #2 / Extractor** | `gemma-4-26b-a4b-it` | `minimal` | `$0.00` (hosted) | Second chat fallback; high-throughput background fact & entity extraction. |
| **Triage & Routing** | `gemini-decision-1` | N/A | `$0.10` / — / `0` output tokens | Single-pass safety screening, memory retrieval gating, and tool-pack classification. |
| **Embeddings** | `gemini-embedding-2` | N/A | `$0.00` (hosted) | 768-dimensional Matryoshka embeddings for semantic memory search and K-means++ clustering. |

### Implicit Prefix Caching

`prompts/system/v1-core.md` (~5,500–6,000 tokens) is intentionally positioned as the invariant leading prefix of every `gemini-4-hydrogen` request, clearing Gemini 4's **4,096-token implicit cache floor** ([Context Caching](https://aistudio.google.com/docs/caching)). Dynamic per-turn context (user profile cards, retrieved memory facts, social graph notes, and timestamps) is appended strictly *after* the static system prompt so the cached prefix achieves up to a 95% input token cost reduction (`$1.50` → `$0.075` per 1M tokens).

### 3-Tier Multi-Key Pool (`GeminiKeyPool`)

`src/adapters/gemini/key-pool.ts` manages up to **32 API keys** (parsed and deduplicated from `GEMINI_API_KEYS` and backwards-compatible `GEMINI_API_KEY`) with up to **16 tracked model buckets per key**. Failover follows a **2D `Key × Model` traversal**: the pool exhausts every healthy key on the current model `M` before stepping down to fallback model `M+1`.

```mermaid
sequenceDiagram
    participant Orch as ToolLoopOrchestrator
    participant Pool as GeminiKeyPool (Keys 1..N)
    participant API as Gemini / Gemma API

    Orch->>Pool: acquire(model = gemini-4-hydrogen)
    Pool-->>Orch: key#1 (Tier 0 HEALTHY)
    Orch->>API: stream(gemini-4-hydrogen, key#1)
    API-->>Orch: 429 Too Many Requests (Retry-After: 20s)
    Orch->>Pool: reportFailure(key#1, Tier 1 Soft Cooldown)
    Orch->>Pool: acquire(model = gemini-4-hydrogen)
    Pool-->>Orch: key#2 (Tier 0 HEALTHY)
    Orch->>API: stream(gemini-4-hydrogen, key#2)
    API-->>Orch: RPD Exhausted -> Tier 2 (30m / 00:00 Pacific)
    Note over Pool: All keys on gemini-4-hydrogen exhausted
    Orch->>Pool: acquire(model = gemma-4-31b-it)
    Pool-->>Orch: key#1 (Healthy on gemma-4-31b-it)
    Orch->>API: stream(gemma-4-31b-it, translated payload)
    API-->>Orch: 200 OK (Stream Completed)
```

| Tier | State | Trigger Condition | Cooldown / Recovery Policy |
| :--- | :--- | :--- | :--- |
| **Tier 0** | `HEALTHY` | Normal operation | Selected via least-recently-used / healthiest-first ordering. |
| **Tier 1** | `TRANSIENT` | HTTP `429` (RPM/TPM), `500`, `502`, `503`, `504`, network timeout | Exponential backoff `15s → 30s → 60s` (±20% jitter). Honors upstream `Retry-After` headers up to 5 minutes. Escalates to Tier 2 after **3 Tier-1 hits within 5 minutes**. |
| **Tier 2** | `DAILY_EXHAUSTED` | RPD / daily quota exhaustion or Tier 1→2 escalation | Cooldown for **30 minutes** or until next `00:00 Pacific` (`America/Los_Angeles`) quota reset. |
| **Tier 3** | `QUARANTINED` | Auth failure (`401`/`403`), billing lock, or `API_KEY_INVALID` | **6-hour quarantine** with **Half-Open single-probe recovery**; keys returning `API_KEY_INVALID` are permanently disabled until process restart. |

### Gemma 4 Compatibility Translation

When a turn fails over from `gemini-4-hydrogen` to `gemma-4-31b-it` or `gemma-4-26b-a4b-it`, `src/adapters/gemini/interactions.adapter.ts` transparently translates unsupported request features:

- Switches `thinking_level` from `low` to `minimal` and strips incompatible thinking-trace blocks.
- Folds `systemInstruction` cleanly into the model-supported turn format when required.
- Disables `tool_search` / `defer_loading` and binds only the pre-selected capability packs chosen by `gemini-decision-1` to keep token overhead minimal.

---

## 3. Hybrid Decision 1 Routing & On-Demand Tool Retrieval

Exposing dozens of tool schemas on every conversational turn inflates prompt tokens, degrades tool-selection precision, and increases latency. Yunimi eliminates unconditional tool loading with a two-stage hybrid architecture:

1. **Stage 1 — Single-Pass Triage (`gemini-decision-1`)**:
   Using the Gemini [Decisions API](https://aistudio.google.com/docs/decisions-api) (`src/adapters/gemini/decisions.adapter.ts`), `TriageService` evaluates each incoming message in a single zero-output-token classification call. It outputs structured routing decisions covering:
   - **Safety & Relevance**: Filters policy violations and non-actionable noise before invoking the chat model.
   - **Memory Lookup Intent**: Signals whether the turn warrants semantic/episodic retrieval or can skip L2 vector queries entirely.
   - **Capability Pack Routing**: Identifies which of the 6 capability packs (if any) are relevant to the user's request.

2. **Stage 2 — Native Tool Retrieval (`tool_search` + `defer_loading`)**:
   On `gemini-4-hydrogen`, tools are registered with `defer_loading: true` alongside Gemini's native `tool_search` declaration ([Tool Retrieval](https://aistudio.google.com/docs/tool-retrieval)). When the model determines an external capability is needed mid-generation, it dynamically fetches only the matching pack definition instead of carrying all schemas in the static prompt. If a request falls back to Gemma 4, the orchestrator automatically hydrates only the packs flagged by Stage 1.

---

## 4. Capability Packs & 5-Gate Security Middleware

All agent actions are consolidated into **6 cohesive capability packs** under `src/core/agent/tools/packs/`. Administrative and moderation packs (kick, ban, timeout, bulk-delete, role mutation) are intentionally excluded by design so Yunimi cannot be prompt-injected into performing destructive server administration.

### Consolidated Capability Packs

| Pack Name | Source File | Supported Actions | External Dependencies |
| :--- | :--- | :--- | :--- |
| **`memory`** | `memory.pack.ts` | `search`, `save`, `forget`, `social` | Memory v2.1 (`MemoryService`, `GuildMemoryService`) |
| **`time_schedule`** | `time-schedule.pack.ts` | `now`, `set_tz`, `msg_time`, `elapsed`, `remind`, `list_reminders`, `cancel_reminder`, `birthday` | `ReminderRepo`, `UserRepo` |
| **`summary`** | `summary.pack.ts` | `summarize_channel`, `summarize_message_link`, `summarize_url` (YouTube & websites) | `SummaryService`, Gemini Files API |
| **`discord_msg`** | `discord-msg.pack.ts` | `edit`, `delete`, `react`, `ignore` | `DiscordActionsAdapter` |
| **`discord_info`** | `discord-info.pack.ts` | `get_user_info`, `get_channel_info`, `get_server_info`, `list_channels` | `DiscordActionsAdapter` |
| **`media_find`** | `media-find.pack.ts` | `gif`, `sticker`, `meme` (strict SFW: `pg-13`, `!nsfw && !spoiler`) | `MediaSearchAdapter` (GIPHY, `meme-api.com`) |

### 5-Gate Tool Security Middleware (`ToolRegistry`)

Every tool invocation emitted by the model passes through five synchronous/asynchronous gates in `src/core/agent/tools/tool-registry.ts` before execution:

1. **Gate 1 — Visibility & Enum Validation**: Rejects unknown tool names, unregistered actions, or arguments failing strict Zod schema validation.
2. **Gate 2 — Scope & Anti-Exfiltration Lock**: Prevents cross-guild and cross-channel data exfiltration. A tool invoked from Guild A cannot read messages, channel metadata, or guild memory belonging to Guild B; DM-private memories cannot be leaked into guild channels.
3. **Gate 3 — Caller Permission Check**: Verifies the invoking Discord user holds the required channel/guild permissions for read operations (e.g., `ViewChannel`, `ReadMessageHistory`).
4. **Gate 4 — Bot Permission Check**: Confirms Yunimi itself holds the necessary permissions in the target channel before issuing REST calls to Discord, avoiding unnecessary `403 Missing Permissions` errors.
5. **Gate 5 — Bounded Rate Limit & Execution Timeout**: Enforces per-user/per-tool cooldowns via a bounded **2,000-entry `LruRateLimiter`** and wraps every tool execution in a strict **6-second `AbortSignal.timeout`**.

### Dual-Mode Summarization Engine (`SummaryService`)

`src/core/summary/summary.service.ts` powers both the `/summary` slash command and the `summary` agent capability pack with distinct output contracts:

- **Discord Channel History**: Fetches up to **100 text-only messages** (stripping embeds/binary attachments), serializes them into a clean `.txt` transcript, uploads the transcript via the Gemini Files API (`src/adapters/gemini/files.adapter.ts`), and deletes/expires temporary uploads cleanly.
- **Discord Message-Link Context Window**: When supplied a Discord message URL (`https://discord.com/channels/<guild>/<channel>/<messageId>`), fetches **up to 50 messages above and 50 messages below** the anchor message (plus the anchor itself), gracefully handling edge boundaries when fewer than 50 or zero messages exist on either side.
- **YouTube & Web URLs**: Summarizes YouTube video URLs and public web pages directly through Gemini's URL/video ingestion pipeline.
- **Command vs. Tool Behavior**:
  - Invoked via **`/summary`**: Produces a standalone, structured neutral summary directly for the user.
  - Invoked via the **`summary` tool** during conversation: Returns condensed structured facts back into the `ToolLoopOrchestrator` so Yunimi weaves the summary seamlessly into her natural conversational persona and reply.

---

## 5. Memory v2.1 Subsystem

Yunimi's Memory v2.1 engine (`src/core/memory/`) provides persistent cross-session recall, user profile cards, guild-wide knowledge, social-graph awareness, and short-lived episodic recaps while strictly respecting the container's 512 MB RAM ceiling.

### 3-Tier Storage & Ingestion Pipeline

```mermaid
flowchart LR
    T[Completed Turn] --> IQ[L1 IngestQueue\n2.0 MB Cap]
    IQ --> SB[SessionBatcher\nMax 2,000 Buckets]
    SB --> EX[Gemma 4 26B Extractor\nMax 3 Concurrent]
    EX --> RC[Reconciler\nDedup & Conflict Resolution]
    RC --> L2[(L2 MongoDB Atlas\n768-d Vector + Collections)]
    L2 --> CN[Gemma 4 31B Consolidator\nProfile Cards & Episodes]
    L2 --> L0[L0 Bounded Caches\n24.0 MB Hard Budget]
    IQ -.->|SIGINT/SIGTERM 4s Budget| MQ[(memory_queue\n48h Spillover TTL)]
```

- **L0 — In-Process Hot Caches (24.0 MB Hard Budget)**: Byte-accounted LRU caches holding hot fact indices, rendered profile cards, active guild memories, social edges, episodic recaps, and recent query embeddings.
- **L1 — Bounded Asynchronous Ingest & Consolidation Pipeline**: Decouples hot-path chat latency from extraction. Completed turns enter `IngestQueue` (`2.0 MB` cap), are grouped by `SessionBatcher` (`2,000` max buckets), extracted by `gemma-4-26b-a4b-it` (`MAX_CONCURRENT_EXTRACTORS: 3`), reconciled for duplicates/contradictions (`reconciler.ts`), and periodically consolidated by `gemma-4-31b-it` (`consolidator.ts`).
- **L2 — MongoDB Atlas & Vector Search**: Durable backing store across `memory_facts`, `memory_profiles`, `guild_memory`, `guild_member_profiles`, `guild_social_edges`, and `memory_episodes`, indexed with a 768-d cosine int8 Atlas Vector Search index (`memory_facts_vector_idx`).

### 24.0 MB Memory Budget Allocation (`src/config/limits.config.ts`)

| Cache Segment | Hard Byte Budget | Purpose |
| :--- | :---: | :--- |
| `hotIndex` | `10.5 MB` | Per-user hot facts and 256-d int8 centroid index entries |
| `profileCard` | `3.0 MB` | Pre-rendered compact user profile cards |
| `ingestQueue` | `2.0 MB` | Buffered turn payloads awaiting Gemma extraction |
| `guildMemory` | `1.5 MB` | Shared server lore, rules, and pinned guild facts |
| `guildMember` | `1.5 MB` | Per-guild member nicknames, roles, and interaction metadata |
| `socialEdge` | `1.5 MB` | Directed user-to-user relationship edges within a guild |
| `episodicSummary` | `1.5 MB` | 10-day rolling conversational recaps (`memory_episodes`) |
| `queryEmbedding` | `0.5 MB` | LRU cache of recent 768-d query embeddings to avoid duplicate API calls |
| Bucket & Overhead Headroom | `2.0 MB` | Map metadata, key strings, and eviction slack |
| **Total Memory v2.1 Cap** | **`24.0 MB`** | **Hard process ceiling enforced across all memory caches** |

### Semantic Ranking, Centroid Index & Lexical Fallback

- **Matryoshka 768-d + 256-d Int8 Centroids (`src/core/memory/centroid-index.ts`)**: Embeddings from `gemini-embedding-2` (768-d) are truncated to 256 dimensions, scalar-quantized to `Int8Array` (4× memory reduction), and clustered with K-means++ centroids for sub-millisecond in-memory pre-filtering before full cosine + recency + importance scoring in `ranker.ts`.
- **Lazy Lexical Timeout Fallback**: If `gemini-embedding-2` or Atlas Vector Search exceeds its latency budget or is degraded under load, `MemoryService` seamlessly falls back to normalized lexical token overlap against L0/L2 facts without stalling the user's reply.
- **Batched Access Tracking**: Fact recency updates (`touchFacts`) are buffered in memory and flushed to MongoDB via `bulkWrite` every **15 seconds**, eliminating per-turn write amplification.

### Privacy Lattice (`src/core/memory/scope.policy.ts`)

Every stored fact is tagged with an immutable visibility scope enforced on both write and read paths:

| Scope | Visibility Rule |
| :--- | :--- |
| `dm_private` | Accessible **only** in direct messages with the owning user. Never surfaced in any guild channel. |
| `guild_shared` | Accessible only within the specific `guildId` where it was recorded (or to the owning user in DM). |
| `global_public` | User-approved general preferences (e.g., timezone, pronouns, display preferences) usable across DMs and shared guilds. |

### 3-Tier RSS Watchdog & Event-Loop Lag Guard (`src/jobs/memory-watchdog.job.ts`)

| Trigger | Threshold | Automated Protective Action |
| :--- | :--- | :--- |
| **Tier 1 (`warn`)** | RSS `>= 260 MB` | Logs warning, trims auxiliary caches, invokes incremental GC if exposed. |
| **Tier 2 (`high`)** | RSS `>= 285 MB` | Pauses new media uploads, evicts 50% of L0 memory caches, sheds low-priority ingest work. |
| **Tier 3 (`critical`)** | RSS `>= 300 MB` | Retains only **25% of L0 hot caches**, enters degraded mode, marks `/health` as `degraded`. |
| **Recovery (`ok`)** | RSS `<= 230 MB` | Restores normal cache capacity and re-enables media uploads. |
| **Event-Loop Lag Guard** | `p99 > 80 ms` (`resolution: 20 ms`) | Enables degraded mode (skips non-essential background work); recovers when `p99 < 40 ms`. |

---

## 6. High-Scale Concurrency & Resource Envelopes

All operational limits are verified in `tests/core/memory-scale.test.ts` and `tests/core/summary-and-scale.test.ts` to sustain **10,000+ total users** and **1,000+ concurrent live users** on a single 512 MB Node.js process.

| Subsystem | Configuration Constant | Value | Rationale |
| :--- | :--- | :---: | :--- |
| **LLM Concurrency** | `MAX_GLOBAL_LLM_CALLS` | `12` | Prevents heap spikes from parallel streaming responses. |
| **Embedding Concurrency** | `MAX_CONCURRENT_EMBEDDINGS` | `8` | Bounds in-flight vector requests during peak bursts. |
| **Extractor Concurrency** | `MAX_CONCURRENT_EXTRACTORS` | `3` | Keeps background Gemma extraction from competing with chat. |
| **User Queues** | `MAX_ACTIVE_USER_QUEUES` | `1,500` | Supports 1,000+ simultaneous users with 50% burst headroom; sheds excess cleanly. |
| **Per-User Queue Depth** | `MAX_USER_DEPTH` | `5` | Prevents single-user spam from backlogging workers. |
| **Session Batcher** | `MAX_SESSION_BUCKETS` | `2,000` | Caps active conversation batching windows before flushing. |
| **Daily Quotas** | `USER_DAILY_MESSAGES` / `GUILD_DAILY_MESSAGES` | `1,000` / `1,000` | Protects monthly budget (`MONTHLY_BUDGET_USD`) from runaway usage. |
| **MongoDB Pool** | `maxPoolSize` / `minPoolSize` | `20` / `2` | Saturates Atlas M0/M2+ connections without socket exhaustion. |
| **Discord.js Caches** | `Message` / `User` / `GuildMember` | `15` / `300` / `100` | Eliminates Discord.js default unbounded cache growth. |
| **Shutdown Spillover** | `SHUTDOWN_FLUSH_BUDGET_MS` | `4,000 ms` | Persists queued ingest items to `memory_queue` before container SIGKILL. |

---

## 7. Slash Commands Reference

Global slash commands are registered via `npm run register-commands` (`scripts/register-commands.ts`).

| Command | Purpose | Key Options / Subcommands | Access Scope |
| :--- | :--- | :--- | :--- |
| **`/ask`** | Direct prompt invocation without mentioning Yunimi | `prompt` (required), optional attachment/context | Guilds & DMs |
| **`/summary`** | Summarize recent channel history, a Discord message link (±50 messages), a YouTube video, or a web page | `count` (1–100 text messages), `link` (Discord message URL, YouTube URL, or web URL), `focus` (optional topic) | Guilds & DMs |
| **`/memory`** | Inspect, add, forget, or clear personal Memory v2.1 facts and profile card | `view`, `add`, `forget`, `clear`, `export` | User-scoped (ephemeral by default) |
| **`/server-memory`** | Manage shared guild lore and server-level memory entries | `view`, `add`, `remove`, `clear` | Guild admins (`ManageGuild`) |
| **`/settings`** | Interactive Discord Components v2 panel for persona, memory toggles, and channel behavior | Opens interactive `settings-v2.ui.ts` control panel | User (DM) / Guild admins |
| **`/timezone`** | Set or view the user's IANA timezone for accurate reminders and time queries | `timezone` (IANA identifier, e.g., `Asia/Kolkata`, `America/New_York`) | User-scoped |

---

## 8. Quick Start & Local Development

### Prerequisites

- **Node.js** `>= 24.17.0`
- **MongoDB Atlas** cluster (M0 free tier or higher, with Vector Search enabled for `memory_facts_vector_idx`)
- **Google AI Studio / Gemini API Key(s)** (one or more keys for `GEMINI_API_KEYS`)
- **Discord Bot Application** configured in the Discord Developer Portal:
  - **Privileged Gateway Intents**: Enable `MESSAGE CONTENT INTENT` and `SERVER MEMBERS INTENT` alongside standard `Guilds`, `GuildMessages`, and `DirectMessages`.
  - **OAuth2 Scopes**: `bot`, `applications.commands`.
  - **Minimal Bot Permissions**: `View Channels`, `Send Messages`, `Send Messages in Threads`, `Embed Links`, `Attach Files`, `Read Message History`, `Add Reactions`. No administrative or moderation permissions are required.

### Installation & Setup

```bash
# 1. Clone the repository
git clone https://github.com/ixmuted/yunimi.git
cd yunimi

# 2. Install dependencies
npm ci

# 3. Configure environment variables
cp .env.example .env
# Edit .env with DISCORD_TOKEN, DISCORD_CLIENT_ID, GEMINI_API_KEYS, MONGO_URI, OWNER_GUILD_ID

# 4. Provision MongoDB collections, TTL indexes, capped audit log, and Vector Search index
npm run setup-indexes

# 5. Register global Discord slash commands
npm run register-commands

# 6. Verify types, build, and test suite
npm run typecheck && npm run build && npm test

# 7. Start in development (watch mode) or production mode
npm run dev
# or:
npm start
```

> **Note**: `npm start` launches Node with `node --max-old-space-size=300 --expose-gc dist/main.js`, matching the production memory envelope on Render.

---

## 9. Configuration & Environment Variables

All environment variables are validated at startup via Zod in `src/config/env.schema.ts`. Missing or malformed required variables cause an immediate fail-fast exit with descriptive diagnostics.

| Variable | Required | Default | Description |
| :--- | :---: | :--- | :--- |
| `DISCORD_TOKEN` | Yes | — | Discord bot gateway token. |
| `DISCORD_CLIENT_ID` | Yes | — | Discord application client ID used for slash command registration. |
| `OWNER_GUILD_ID` | Yes | — | Primary administrative guild ID for operational controls. |
| `MONGO_URI` | Yes | — | MongoDB Atlas connection string. |
| `MONGO_DB_NAME` | No | `yunimi` | Target MongoDB database name. |
| `GEMINI_API_KEYS` | Yes* | — | Comma-, semicolon-, or newline-separated pool of Gemini API keys (up to 32) for 3-tier failover. |
| `GEMINI_API_KEY` | Yes* | — | Backwards-compatible single key; automatically merged and deduplicated with `GEMINI_API_KEYS`. |
| `NODE_ENV` | No | `production` | Runtime environment (`development`, `production`, `test`). |
| `PORT` | No | `3000` | Fastify HTTP server port for `/health` and webhooks. |
| `PRIMARY_CHAT_MODEL` | No | `gemini-4-hydrogen` | Primary chat model (`gemini-4-hydrogen`, `gemma-4-31b-it`, `gemma-4-26b-a4b-it`). |
| `CHAT_FALLBACK_MODELS` | No | `gemma-4-31b-it,gemma-4-26b-a4b-it` | Comma-separated ordered fallback chain. |
| `ENABLE_MEMORY` | No | `true` | Master toggle for the Memory v2.1 retrieval and ingestion subsystem. |
| `MEMORY_EXTRACTOR_MODE` | No | `gemma` | Extraction pipeline mode (`gemma` real-time async or `batch` flex). |
| `GEMMA_EXTRACT_MODEL` | No | `gemma-4-26b-a4b-it` | Model used for background fact and entity extraction. |
| `GEMMA_CONSOLIDATE_MODEL` | No | `gemma-4-31b-it` | Model used for memory deduplication and profile card consolidation. |
| `MONTHLY_BUDGET_USD` | No | `10` | Monthly LLM spend ceiling enforced by `BudgetGuardService`. |
| `GIPHY_API_KEY` | No | — | Enables `gif` and `sticker` in the `media_find` pack. |
| `GEMINI_WEBHOOK_SECRET` | No | — | HMAC verification secret for `/webhooks/gemini` async batch callbacks. |
| `ENABLE_GOOGLE_SEARCH` | No | `false` | Enables Google Search grounding tool on supported models. |
| `ENABLE_FILE_SEARCH` | No | `false` | Enables Owner-Server knowledge search (free MongoDB `knowledge_chunks` vector/lexical search by default; optional paid Gemini File Search if `FILE_SEARCH_STORE_NAME` starts with `fileSearchStores/`). |
| `FILE_SEARCH_STORE_NAME` | No | — | Resource name of the Gemini File Search store (when `ENABLE_FILE_SEARCH=true`). |
| `LOG_LEVEL` | No | `info` | Pino log verbosity (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`). |

*\*At least one key must be supplied via `GEMINI_API_KEYS` or `GEMINI_API_KEY`.*

---

## 10. MongoDB Schema, TTL Policies & Vector Search

Running `npm run setup-indexes` (`scripts/setup-indexes.ts`) idempotently provisions all required collections, compound indexes, TTL expiration policies, and the Atlas Vector Search index.

| Collection | Primary Indexes | Retention / TTL Policy | Purpose |
| :--- | :--- | :--- | :--- |
| `memory_facts` | `{ userId, status, importance, lastAccessedAt }`, `{ userId, scope.kind, scope.guildId, status }` | Permanent (no TTL) | Atomic user facts with 768-d embeddings and privacy scopes. |
| `memory_profiles` | `_id` (`userId`) | Permanent (no TTL) | Consolidated compact profile cards per user. |
| `guild_memory` | `_id` (`guildId`) | Permanent (no TTL) | Shared server lore and guild-level facts. |
| `guild_member_profiles` | `{ guildId, updatedAt }` | Permanent (no TTL) | Per-guild member context and behavioral metadata. |
| `guild_social_edges` | `{ guildId, updatedAt }` | Permanent (no TTL) | Directed social interaction graph between guild members. |
| `memory_episodes` | `{ conversationKey, createdAt }`, `{ expiresAt }` | **10 days** (`expiresAt` TTL) | Rolling short-term episodic conversation recaps. |
| `memory_queue` | `{ createdAt }` | **48 hours** TTL | Spillover buffer for graceful shutdown & retry recovery. |
| `memory_audit` | Capped collection | **5 MB capped** | Bounded audit trail of memory writes, reconciliations, and deletions. |
| `conversations` | `{ updatedAt }` | **30 days** TTL | Rolling channel/DM conversation state. |
| `scheduled_reminders` | `{ status, fireAt }`, `{ userId, status }` | Managed by poller | Persistent user reminders polled by `reminder-poller.job.ts`. |
| `usage_daily` | `{ date, scopeType, scopeId }` (unique) | **90 days** TTL | Daily token, message, and USD cost accounting. |
| `idempotency` | `{ createdAt }` | **5 minutes** TTL | Deduplicates retried Discord interactions and webhooks. |
| `jobs` | `{ interactionId }` (unique), `{ createdAt }` | **7 days** TTL | Tracks asynchronous batch/webhook job state. |
| `users` | `{ birthday.month, birthday.day }` (sparse) | Permanent | User preferences, timezone, and optional birthday metadata. |

### Atlas Vector Search Index (`memory_facts_vector_idx`)

`setup-indexes.ts` creates a `vectorSearch` index on `memory_facts` automatically. On Atlas M0 clusters where programmatic Search Index creation is restricted, create `memory_facts_vector_idx` manually in the Atlas UI using the exact JSON definition from `src/adapters/mongo/repositories/memory.repo.ts`:

```json
{
  "fields": [
    {
      "type": "vector",
      "path": "emb.v",
      "numDimensions": 768,
      "similarity": "cosine",
      "quantization": "scalar"
    },
    { "type": "filter", "path": "userId" },
    { "type": "filter", "path": "status" },
    { "type": "filter", "path": "scope.kind" },
    { "type": "filter", "path": "scope.guildId" }
  ]
}
```

---

## 11. Project Directory Structure

```text
yunimi/
├── .github/workflows/
│   └── ci.yml                       # GitHub Actions: typecheck, build, and Vitest suite
├── prompts/system/
│   └── v1-core.md                   # Single active cached system prompt (~5.5k–6k tokens)
├── scripts/
│   ├── register-commands.ts         # Registers all 6 global Discord slash commands
│   ├── setup-indexes.ts             # Provisions MongoDB indexes, TTLs, capped audit, vector index
│   └── smoke-test.ts                # Live environment connectivity smoke check
├── src/
│   ├── main.ts                      # Composition root, dependency wiring, graceful 4s shutdown
│   ├── config/                      # Zod env schema, limits, model pricing, safety settings
│   ├── core/
│   │   ├── agent/                   # ToolLoop orchestrator, 5-gate ToolRegistry, 6 capability packs
│   │   ├── conversation/            # Media router and cached-prefix prompt assembler
│   │   ├── memory/                  # Memory v2.1: caches, centroids, ranker, reconciler, consolidator
│   │   ├── pipeline/                # Message orchestrator, Decision 1 triage, bounded user queues
│   │   ├── ports/                   # Hexagonal interfaces (LLM, Memory, Discord, Files, Storage)
│   │   ├── quota/                   # Budget guard, daily quotas, LRU rate limiter
│   │   ├── settings/                # Effective user/guild settings resolution
│   │   └── summary/                 # Dual-mode Discord / YouTube / URL summarization service
│   ├── adapters/
│   │   ├── discord/                 # Discord REST/Gateway action adapter
│   │   ├── gemini/                  # Key pool, interactions, decisions, embeddings, files, extractor
│   │   ├── http/                    # External SFW media search adapter (GIPHY & meme-api)
│   │   └── mongo/                   # Connection pool, usage flusher, and 11 domain repositories
│   ├── transport/discord/           # Client factory, events, ingestion normalizers, stream presenters
│   ├── http/                        # Fastify server, /health endpoint, /webhooks/gemini handler
│   ├── jobs/                        # RSS/lag watchdog, reminder poller, periodic cache cleaner
│   └── shared/                      # Logger, bounded LRU cache, error types, Discord/text helpers
├── tests/
│   ├── helpers/fixtures.ts          # Shared mock ports, factories, and deterministic fixtures
│   ├── adapters/                    # GeminiKeyPool & Gemma 4 fallback unit tests
│   ├── core/                        # Privacy lattice, scale budgets, tool routing, summary tests
│   └── pipeline/                    # End-to-end orchestrator & watchdog integration tests
├── package.json
├── render.yaml
└── tsconfig.json
```

---

## 12. Testing & Continuous Integration

### npm Scripts

| Command | Description |
| :--- | :--- |
| `npm run typecheck` | Runs `tsc --noEmit` across the entire TypeScript project. |
| `npm run build` | Compiles ESM output to `dist/`. |
| `npm test` | Executes the modular Vitest suite (`vitest run`). |
| `npm run dev` | Starts local development server with `tsx watch`. |
| `npm start` | Launches production server with `--max-old-space-size=300 --expose-gc`. |
| `npm run setup-indexes` | Idempotently provisions MongoDB indexes and Atlas Vector Search. |
| `npm run register-commands` | Syncs all 6 slash commands with Discord's global REST endpoint. |
| `npm run smoke-test` | Verifies live configuration and external service reachability. |

### Modular Test Suite (7 Suites · 23 Tests)

| Test File | Coverage Scope |
| :--- | :--- |
| `tests/adapters/gemini-key-pool.test.ts` | 3-tier failover state machine, `Retry-After`, Tier 1→2 escalation, Half-Open probe, key masking. |
| `tests/adapters/gemma-fallback.test.ts` | 2D `Key × Model` failover to Gemma 4 31B/26B and compatibility payload translation. |
| `tests/core/memory-privacy-ranker.test.ts` | Privacy lattice isolation (`dm_private` vs `guild_shared`), Matryoshka cosine/recency ranking. |
| `tests/core/memory-scale.test.ts` | 24 MB hard budget eviction, 256-d int8 centroid index, 10-day episodic TTL, 4s shutdown spillover. |
| `tests/core/tool-registry-routing.test.ts` | Hybrid Decision 1 routing, `tool_search`/`defer_loading`, 5-gate anti-exfiltration & rate limits. |
| `tests/core/summary-and-scale.test.ts` | `/summary` 100-msg `.txt` upload, ±50 message-link edge cases, 1,500 user-queue burst shedding. |
| `tests/pipeline/orchestrator-and-watchdog.test.ts` | End-to-end message pipeline, 3-tier RSS cache shedding (`260/285/300 MB`), event-loop lag guard. |

### Continuous Integration (`.github/workflows/ci.yml`)

Every push and pull request targeting `main` runs on `ubuntu-latest` with Node.js `24.x` and executes `npm ci`, `npm run typecheck`, `npm run build`, and `npm test` sequentially. Merges require all three stages to pass cleanly.

---

## 13. Production Deployment & Observability

### Render Deployment (`render.yaml`)

Yunimi is configured for zero-downtime deployment on Render's **512 MB** web service tier:

- **Build Command**: `npm ci && npm run build`
- **Start Command**: `node --max-old-space-size=300 --expose-gc dist/main.js`
- **Health Check Path**: `/health`

### HTTP Endpoints

| Endpoint | Method | Description |
| :--- | :---: | :--- |
| `/health` | `GET` | Returns `200 OK` (`status: "ok"` or `"degraded"`) or `503 Service Unavailable` (`status: "unhealthy"` when Discord Gateway is disconnected). |
| `/webhooks/gemini` | `POST` | Authenticated webhook receiver (`GEMINI_WEBHOOK_SECRET`) for asynchronous Gemini Batch API job completions. |

### Sample `/health` Payload

API keys in `keyPool` are always masked to their ordinal index and last 4 characters (`key#1 (...abcd)`):

```json
{
  "status": "ok",
  "timestamp": "2026-11-29T19:00:00.000Z",
  "uptimeSec": 86412,
  "gateway": {
    "ready": true,
    "wsStatus": 0,
    "pingMs": 38,
    "guilds": 142
  },
  "mongo": {
    "healthy": true
  },
  "memory": {
    "rssMb": 148.42,
    "heapUsedMb": 74.15,
    "heapTotalMb": 112.0,
    "externalMb": 14.8
  },
  "queues": {
    "activeUserQueues": 18,
    "queuedMessages": 21,
    "activeTypingTimers": 12,
    "memoryIngestQueued": 4
  },
  "caches": {
    "rateLimiterBuckets": 412,
    "settingsCache": 135,
    "quotaCache": 390,
    "filesUriCache": 9,
    "hotIdempotency": 64,
    "memoryV2Bytes": 6422528,
    "toolRateLimitEntries": 87,
    "lastBotMessages": 142
  },
  "watchdog": {
    "state": "ok",
    "mediaUploadsPaused": false,
    "degradedMode": false,
    "eventLoopP99Ms": 11.4
  },
  "keyPool": {
    "totalKeys": 4,
    "healthyKeys": 4,
    "keys": [
      { "label": "key#1 (...9f2a)", "tier": 0, "state": "HEALTHY" }
    ]
  }
}
```

---

## 14. Security, Privacy & Operational Runbook

### Security & Privacy Controls

- **Zero Secret Leakage**: API keys, Discord tokens, and MongoDB URIs are never printed in Pino logs or HTTP diagnostics; `GeminiKeyPool` exposes only masked identifiers (`key#N (...last4)`).
- **Least-Privilege Surface**: Destructive moderation tools are excluded from the codebase, and every read/write tool enforces caller + bot permission parity and guild/DM scope isolation.
- **User-Controlled Erasure**: Users can inspect, export, selectively delete, or permanently wipe their stored facts and profile card at any time via `/memory`.
- **SFW External Media**: `MediaSearchAdapter` restricts GIPHY responses to `rating=pg-13`, rejects `nsfw` or `spoiler` memes, caps JSON payloads at `512 KB`, and isolates upstream failures behind a 60-second circuit breaker.

### Troubleshooting & Remediation

| Symptom | Likely Cause | Diagnostic & Remediation |
| :--- | :--- | :--- |
| `/health` returns `status: "degraded"` with `watchdog.state: "critical"` | Container RSS exceeded `300 MB` during a traffic spike or media burst. | Verify `NODE_OPTIONS` / start command includes `--max-old-space-size=300 --expose-gc`; watchdog automatically trims L0 caches to 25% and recovers at `<= 230 MB`. |
| `/health` shows a key stuck in `Tier 3 (QUARANTINED)` | Invalid API key (`API_KEY_INVALID`), revoked billing, or `401`/`403` response. | Rotate the flagged key (identified via its masked last-4 suffix) in `GEMINI_API_KEYS` and redeploy; transient auth errors auto-probe after 6 hours. |
| Memory retrieval falls back to lexical matches | `memory_facts_vector_idx` is missing on Atlas M0 or `gemini-embedding-2` timed out. | Confirm `memory_facts_vector_idx` exists and is `READY` in MongoDB Atlas Search UI; run `npm run setup-indexes` on M2+ clusters. |
| Slash commands not appearing in Discord | Global command registration not run or Discord client cache lag. | Execute `npm run register-commands` and restart the Discord client (`Ctrl+R`). |
| Pending facts lost on abrupt container kill | Process received `SIGKILL` before the 4-second shutdown window finished. | Ensure the orchestrator sends `SIGTERM` with at least a 5–10s grace period so `stop(4000)` flushes queued items to `memory_queue`. |

---

## 15. Architecture & Contribution Guidelines

When extending Yunimi, maintain the following engineering contracts:

1. **Respect Hexagonal Boundaries**: Domain code in `src/core/` must never import `discord.js`, `mongodb`, `fastify`, or `@google/genai` directly. Introduce or extend a port interface in `src/core/ports/` and implement it under `src/adapters/`.
2. **Bound Every In-Memory Structure**: Never introduce an unbounded `Map`, `Set`, or array for per-user, per-guild, or per-channel state. Use `LruCache` (`src/shared/lru-cache.ts`) or register byte-accounted segments inside `MemoryCaches` (`src/core/memory/memory.caches.ts`).
3. **Register New Tools via Capability Packs**: Group related actions inside a single pack under `src/core/agent/tools/packs/`, declare explicit Zod schemas, set appropriate caller/bot permissions, and register the pack in `ToolRegistry` so all 5 security gates apply automatically.
4. **Verify Locally Before Opening a PR**: Run the full verification gate—`npm run typecheck && npm run build && npm test`—and add focused Vitest coverage under `tests/{adapters,core,pipeline}/` for any new routing rule, cache bound, or failover path.
