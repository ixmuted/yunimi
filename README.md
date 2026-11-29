# Yunimi

High-performance Discord AI bot built in strict ESM TypeScript (`Node.js >= 24.17.0`) designed to run up to 10,000 members on Render Free Tier (512 MB RAM) and MongoDB Atlas M0 with `<= 300 MB` peak RSS.

## Architecture Highlights
- **Strictly 3 Gemini Models:** `gemini-4-hydrogen`, `gemini-decision-1`, and `gemini-embedding-2`.
- **Memory:** 10-message sliding window (`$slice: -10`) per conversation in MongoDB.
- **Custom Tools:** Strictly 3 timezone/time tools (`set_timezone`, `get_current_datetime`, `get_message_timestamp`).
- **Dual-Layer Safety:** `gemini-decision-1` front-door filter + Gemini native `safety_settings` (`harassment: block_only_high` so casual banter/roasting passes through while severe harm & jailbreaks are blocked).
- **Owner-Server Multimodal Gate:** Full native multimodal pass-through (zero FFmpeg/`sharp`) on `OWNER_GUILD_ID` with strict attachment/size/duration/concurrency caps; strictly text-only on all other servers.
- **Daily Quotas:** 1,000 messages/day per user and per server, resetting automatically at `00:00 UTC`.
- **4-Layer RAM Guard:** `discord.js` `cacheWithLimits`, built-in sweepers, 30s `AppCleanerJob`, and 15s `MemoryWatchdogJob` (240 MB warn / 275 MB critical / 220 MB recover).

## Quick Start
```bash
cp .env.example .env
npm ci
npm run setup-indexes
npm run register-commands
npm run build
npm start
```

## Verification
```bash
npm run typecheck
npm test
npm run smoke-test
```
