export const YUNIMI_INVITE_URL =
  'https://discord.com/oauth2/authorize?client_id=1576690932609192048';

import type { LegalFaqItem, LegalFlowNode, LegalTint } from './legal.types.js';

export interface HelpGuideCard {
  readonly id: string;
  readonly icon: string;
  readonly tint: LegalTint;
  readonly badge: string;
  readonly title: string;
  readonly summary: string;
  readonly topics: readonly string[];
  readonly keywords: string;
}

export const HELP_FLOW_NODES: readonly LegalFlowNode[] = [
  {
    icon: 'message',
    tint: 'slate',
    kicker: 'Step 01 • Trigger',
    title: 'Ping, Reply, or /ask',
    subtitle: 'Mention @Yunimi, reply to her message, run /ask, or chat in an auto-reply channel.',
  },
  {
    icon: 'zap',
    tint: 'clay',
    kicker: 'Step 02 • Default',
    title: 'Fast Mode (Groq)',
    subtitle:
      'Text-only replies using Yunimi’s sweet girlfriend persona + last 5 messages across 4 Groq models.',
    dark: true,
  },
  {
    icon: 'shield-check',
    tint: 'olive',
    kicker: 'Step 03 • Fallback & Full',
    title: 'Gemma 4 + Memory/Tools',
    subtitle:
      'If Groq is rate-limited or Fast Mode is Off, runs full Gemma chain with enabled memory & tools.',
  },
];

export const HELP_GUIDES: readonly HelpGuideCard[] = [
  {
    id: 'fast-mode',
    icon: 'zap',
    tint: 'clay',
    badge: 'Default ON',
    title: 'Fast Mode & Groq Acceleration',
    summary:
      'Instant text-only replies powered by Groq (gpt-oss-20b → gpt-oss-120b → qwen3.8-27b → allam-2-7b) with automatic fallback to the full Gemma 4 pipeline.',
    topics: [
      'Uses Yunimi’s personality + your last 5 messages',
      'Skips memory prefetch, media downloads, and tools for speed',
      'Toggle Off anytime in /settings for full Memory & Tools',
    ],
    keywords: 'fast mode groq speed gemma fallback latency 5 messages',
  },
  {
    id: 'commands',
    icon: 'terminal',
    tint: 'fig',
    badge: 'Slash Commands',
    title: 'Chatting, /ask, and /settings',
    summary:
      'Interact naturally in servers or DMs with real @mention support, nickname awareness, and interactive Component v2 settings panels.',
    topics: [
      '/settings — manage User & Server preferences in one panel',
      '/ask — direct prompt command anywhere Yunimi is installed',
      'Continuous Reply & Auto-Reply channels remove the need to ping',
    ],
    keywords: 'ask settings slash command ping mention continuous reply auto reply',
  },
  {
    id: 'memory-privacy',
    icon: 'lock',
    tint: 'olive',
    badge: 'Opt-in',
    title: 'Memory v2 & Privacy Lattice',
    summary:
      'Long-term User Memory and Server Memory are OFF by default. When enabled, Privacy Lattice strictly separates DM secrets from public servers.',
    topics: [
      'View saved profile cards & facts in /settings → Page 2',
      'Download recent history as a .txt export anytime',
      'Clear Data immediately wipes personal history and saved memory',
    ],
    keywords: 'memory privacy lattice dm isolation export download clear delete',
  },
  {
    id: 'server-override',
    icon: 'sliders',
    tint: 'kraft',
    badge: 'Admins',
    title: 'Server Settings & Server Override',
    summary:
      'Admins with Manage Server can lock reply style, server persona, allowed channels, and enforce Fast Mode for everyone in the server.',
    topics: [
      'Allowed Channels restricts Yunimi to selected text channels',
      'Server Override enforces server Fast Mode (On or Off) over user settings',
      'Custom Server Persona tailors Yunimi’s tone per community',
    ],
    keywords: 'server override admin manage guild allowed channels custom persona',
  },
  {
    id: 'quotas-safety',
    icon: 'gauge',
    tint: 'sky',
    badge: 'Limits',
    title: 'Daily Quotas, Mentions & Safety',
    summary:
      'Fair daily UTC quotas keep Yunimi fast and reliable, with automatic mention resolution and strict core safety boundaries.',
    topics: [
      '500 messages/day per user • 1,000 messages/day per server',
      'Resets automatically every day at 00:00 UTC',
      'Blunt, witty banter while blocking slurs, CSAM, and self-harm',
    ],
    keywords: 'quota rate limit 500 1000 utc reset safety harassment mentions',
  },
];

export const HELP_FAQS: readonly LegalFaqItem[] = [
  {
    question: 'How do I switch between Fast Mode and Full Mode (Memory & Tools)?',
    answerHtml:
      'Run <code class="inline-code">/settings</code> → <strong>User Settings</strong> → toggle <strong>Fast Mode</strong> Off to unlock opt-in Memory, reminders, and tools. Note that if a server admin has enabled <strong>Server Override</strong>, the server’s Fast Mode setting takes priority inside that server.',
  },
  {
    question: 'What happens if Groq hits a rate limit during Fast Mode?',
    answerHtml:
      'Yunimi rotates across all 4 configured Groq fast models automatically. If every Groq model is unavailable or rate-limited, she seamlessly falls back to the full Gemma 4 chat pipeline (using your enabled memory and tools) with no broken reply.',
  },
  {
    question: 'Does Yunimi remember things by default?',
    answerHtml:
      'No. Both User Memory and Server Memory are <strong>OFF by default</strong>. The AI only reads the latest 5 messages (Fast Mode) or 10 messages (Full Mode) per turn, while your full chat history is archived so you can download or clear it anytime in <code>/settings</code>.',
  },
  {
    question: 'How do I wipe my chat history and saved memory?',
    answerHtml:
      'Open <code class="inline-code">/settings</code> → <strong>User Settings</strong> → <strong>Page 2</strong> → click <strong>Clear Data</strong> → <strong>Confirm Clear All</strong>. Everything is deleted immediately.',
  },
];
