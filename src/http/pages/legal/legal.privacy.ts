import type { LegalFact, LegalFaqItem, LegalFlowNode, LegalSection } from './legal.types.js';

export const LEGAL_EFFECTIVE_DATE = 'December 2026';
export const YUNIMI_REPO_URL = 'https://github.com/ixmuted/yunimi';

export const PRIVACY_FACTS: readonly LegalFact[] = [
  {
    icon: 'zap',
    tint: 'clay',
    title: 'Minimal Fast Mode by default',
    text: 'By default, Yunimi runs in text-only Fast Mode using only your last 5 messages — no long-term memory or tools.',
  },
  {
    icon: 'lock',
    tint: 'fig',
    title: 'Memory is strictly opt-in',
    text: 'Long-term User Memory and Server Memory stay OFF by default until you explicitly enable them in /settings.',
  },
  {
    icon: 'shield',
    tint: 'olive',
    title: 'DM & server privacy isolation',
    text: 'Private DM memories never surface in public servers, and one server’s context never leaks into another.',
  },
  {
    icon: 'trash',
    tint: 'kraft',
    title: 'Export or wipe anytime',
    text: 'Use /settings at any time to inspect saved memory, download recent chat history, or permanently clear all data.',
  },
];

export const PRIVACY_FLOW_NODES: readonly LegalFlowNode[] = [
  {
    icon: 'message',
    tint: 'clay',
    kicker: 'Step 01 • Input',
    title: 'Discord Message',
    subtitle: 'Only messages where Yunimi is mentioned, replied to, or active in an auto-reply channel are read.',
  },
  {
    icon: 'zap',
    tint: 'olive',
    kicker: 'Step 02 • Processing',
    title: 'Fast Mode or Opt-in Full Mode',
    subtitle: 'Fast Mode sends only persona + last 5 text msgs to Groq. Full Mode uses Gemini/Gemma with Privacy Lattice.',
    dark: true,
  },
  {
    icon: 'database',
    tint: 'kraft',
    kicker: 'Step 03 • Lifecycle',
    title: 'Auto-TTL & Instant Wipe',
    subtitle: 'Chat history is saved until you clear it via /settings; recaps expire after 10 days.',
  },
];

export const PRIVACY_SECTIONS: readonly LegalSection[] = [
  {
    id: 'overview',
    title: 'Overview and scope',
    html: `
      <p>Yunimi is an AI-powered Discord companion bot offering low-latency conversational replies, optional opt-in memory, reminders, chat and URL summaries, and server controls through <code class="inline-code">/settings</code> and <code class="inline-code">/ask</code>. This Privacy Policy explains what Discord data Yunimi processes, how it is isolated and stored, which AI providers handle requests, and how you can inspect or erase your data.</p>
      <p>If you interact with a self-hosted Yunimi instance, the operator of that deployment acts as the data controller for its MongoDB database, API keys, and retention settings.</p>`,
  },
  {
    id: 'data-processed',
    title: 'Information we process',
    html: `
      <div class="doc-table-wrap">
        <table class="doc-table">
          <thead><tr><th>Data</th><th>Examples</th><th>Why we process it</th></tr></thead>
          <tbody>
            <tr><td><strong>Discord identifiers</strong></td><td>User ID, server (guild) ID, channel ID, username, display name, server nickname, and public roles</td><td>Addressing the right speaker, resolving <code class="inline-code">@mentions</code>, checking server permissions, and scoping settings.</td></tr>
            <tr><td><strong>Recent conversation text</strong></td><td>Messages where Yunimi is pinged, replied to, or active in an auto-reply channel</td><td>Maintaining rolling short-term context (last <strong>5 messages</strong> in Fast Mode, up to <strong>10 messages</strong> in Full Mode).</td></tr>
            <tr><td><strong>Settings &amp; preferences</strong></td><td>Fast Mode toggle, reply format, continuous reply, timezone, custom persona, allowed channels, and Server Override</td><td>Persisting your <code class="inline-code">/settings</code> choices reliably across restarts.</td></tr>
            <tr><td><strong>Opt-in Memory v2 data</strong></td><td>Saved personal facts, profile summary cards, server cards, episodic session recaps, and public social pair notes</td><td>Stored <strong>only</strong> when you or a server admin explicitly enables Memory in <code class="inline-code">/settings</code> (OFF by default).</td></tr>
            <tr><td><strong>Reminders &amp; birthdays</strong></td><td>Reminder text, scheduled timestamp, target channel/DM, and optional birth month/day</td><td>Delivering scheduled reminders and birthday notices you ask Yunimi to set.</td></tr>
            <tr><td><strong>Usage &amp; quota counters</strong></td><td>Daily message counts, token usage totals, and per-minute rate-limit buckets</td><td>Enforcing fair daily quotas (500 msgs/day per user, 1,000 msgs/day per server) and preventing spam.</td></tr>
          </tbody>
        </table>
      </div>`,
  },
  {
    id: 'fast-mode-and-memory',
    title: 'Fast Mode, opt-in Memory, and Privacy Lattice',
    html: `
      <p>Yunimi is architected to minimize data collection and cross-context exposure:</p>
      <ul>
        <li><strong>Fast Mode (ON by default).</strong> Sends only Yunimi’s personality, your message, and up to the last <strong>5</strong> text messages in the active channel or DM. Memory prefetch, background memory extraction, media routing, and tools are skipped unless you disable Fast Mode in <code class="inline-code">/settings</code> (or a server enforces its setting via Server Override).</li>
        <li><strong>Opt-in Memory (OFF by default).</strong> Both Personal Memory and Server Memory remain disabled until explicitly toggled ON.</li>
        <li><strong>Privacy Lattice isolation.</strong> Private DM memories are never exposed inside public servers, and one server’s context never leaks into another server.</li>
      </ul>
      <div class="doc-callout doc-callout-tip">
        <div class="doc-callout-icon" aria-hidden="true">✦</div>
        <div>
          <div class="doc-callout-title">Automatic fallback transparency</div>
          <div class="doc-callout-text">If all Groq Fast Mode models are temporarily unavailable or rate-limited, Yunimi automatically falls back to the Gemma chat chain using your currently enabled memory and tool settings.</div>
        </div>
      </div>`,
  },
  {
    id: 'third-parties',
    title: 'Third-party AI and infrastructure providers',
    html: `
      <p>To generate replies and persist settings, Yunimi sends only the active turn context required by each provider:</p>
      <ul>
        <li><strong>Discord API.</strong> Receives and sends messages, slash commands, embeds, components, and reactions under Discord’s Privacy Policy.</li>
        <li><strong>Groq API.</strong> Processes text-only Fast Mode prompts and rolling 5-message history when Fast Mode is active.</li>
        <li><strong>Google Gemini &amp; Gemma API.</strong> Processes Full Mode turns, embeddings for opt-in Memory v2, summaries, authorized media attachments, and fallback turns when Groq is unavailable.</li>
        <li><strong>MongoDB Atlas.</strong> Stores user/server settings, rolling conversation history, opt-in memory records, reminders, and daily usage counters.</li>
        <li><strong>Optional media search (GIPHY / SFW meme lookup).</strong> Called only on authorized servers when explicitly requested or triggered by a tool call.</li>
      </ul>
      <p><strong>No selling or ad tracking.</strong> Yunimi never sells, rents, or brokers Discord messages, user profiles, or server data to advertisers or data brokers.</p>`,
  },
  {
    id: 'retention',
    title: 'Retention and automatic cleanup',
    html: `
      <div class="doc-table-wrap">
        <table class="doc-table">
          <thead><tr><th>Data</th><th>How long it is kept</th></tr></thead>
          <tbody>
            <tr><td><strong>Chat history archive</strong></td><td>Saved permanently for full user &amp; server export (LLM context still uses only the latest 5–10 messages) until you clear it via <code>/settings</code>.</td></tr>
            <tr><td><strong>Episodic session recaps</strong></td><td>Automatically purged after <strong>10 days</strong> via MongoDB TTL index.</td></tr>
            <tr><td><strong>Temporary media uploads</strong></td><td>Gemini Files API references expire automatically (cache TTL 47 hours), and large summary text uploads are deleted immediately after processing.</td></tr>
            <tr><td><strong>Opt-in Memory &amp; settings</strong></td><td>Kept until you turn them off, forget individual facts, or click <strong>Clear Data</strong> in <code class="inline-code">/settings</code>.</td></tr>
          </tbody>
        </table>
      </div>`,
  },
  {
    id: 'rights',
    title: 'Your controls and data deletion',
    html: `
      <p>You can inspect, export, or permanently delete your data directly inside Discord using <code class="inline-code">/settings</code>:</p>
      <ul>
        <li><strong>Toggle features anytime.</strong> Enable or disable Fast Mode, Personal Memory, Continuous Reply, or Custom Persona in one click.</li>
        <li><strong>Inspect &amp; export.</strong> Click <strong>View Memory</strong> to inspect saved facts/cards, or <strong>Download</strong> to export your recent conversation history as a <code class="inline-code">.txt</code> file.</li>
        <li><strong>Immediate deletion.</strong> Click <strong>Clear Data</strong> → <strong>Confirm Clear All</strong> to immediately purge your DM/cross-context history and all saved personal memory. Server admins with Manage Server permission can do the same for shared server history and server memory.</li>
      </ul>`,
  },
  {
    id: 'children',
    title: 'Children’s privacy',
    html: `<p>Yunimi operates exclusively on Discord and is not directed to children under the age of 13 (or the minimum digital consent age required in your jurisdiction under Discord’s Terms of Service). We do not knowingly collect data from users below Discord’s minimum age.</p>`,
  },
  {
    id: 'contact',
    title: 'Updates and contact',
    html: `
      <p>We may update this Privacy Policy as Yunimi evolves. Material changes update the effective date at the top of this page. For privacy questions, security disclosures, or manual deletion requests, open an issue at <a href="${YUNIMI_REPO_URL}/issues" target="_blank" rel="noopener noreferrer">${YUNIMI_REPO_URL}/issues</a>.</p>
      <p>Using Yunimi also means accepting the <a href="/terms">Terms of Service</a>.</p>`,
  },
];

export const PRIVACY_FAQS: readonly LegalFaqItem[] = [
  {
    question: 'Does Yunimi read every message in my server?',
    answerHtml:
      'No. Yunimi only processes messages where it is explicitly pinged (<code class="inline-code">@Yunimi</code>), replied to, invoked via slash command (<code class="inline-code">/ask</code>, <code class="inline-code">/settings</code>), or inside channels where an admin enabled Auto-Reply or Continuous Reply.',
  },
  {
    question: 'Can people in a public server see what I told Yunimi in DMs?',
    answerHtml:
      'Never. Yunimi’s Privacy Lattice enforces strict scope isolation: DM-only memories are blocked from being retrieved or revealed inside public servers, and each server’s memory is isolated from every other server.',
  },
  {
    question: 'How do I delete everything Yunimi knows about me?',
    answerHtml:
      'Run <code class="inline-code">/settings</code> in Discord → open <strong>User Settings</strong> → go to <strong>Page 2 (Memory &amp; Data)</strong> → click <strong>Clear Data</strong> → <strong>Confirm Clear All</strong>. Your personal history and saved memory are purged immediately.',
  },
];
