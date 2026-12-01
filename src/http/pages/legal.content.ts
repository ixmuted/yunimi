export type LegalTint = 'clay' | 'olive' | 'kraft' | 'fig' | 'cactus' | 'slate';

export interface LegalFact {
  readonly icon: 'lock' | 'shield' | 'zap' | 'trash' | 'scale' | 'gauge' | 'bot' | 'github';
  readonly tint: LegalTint;
  readonly title: string;
  readonly text: string;
}

export interface LegalSection {
  readonly id: string;
  readonly title: string;
  readonly html: string;
}

export const LEGAL_EFFECTIVE_DATE = 'December 1, 2026';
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
    text: 'Long-term User Memory and Server Memory are OFF by default and only activate when you turn them on in /settings.',
  },
  {
    icon: 'shield',
    tint: 'olive',
    title: 'DM & server privacy isolation',
    text: 'Private DM memories are never revealed in public servers, and one server’s context never leaks into another.',
  },
  {
    icon: 'trash',
    tint: 'kraft',
    title: 'Export or wipe anytime',
    text: 'Use /settings at any time to view your saved memory, download recent chat history, or permanently clear all data.',
  },
];

export const PRIVACY_SECTIONS: readonly LegalSection[] = [
  {
    id: 'overview',
    title: 'Overview and scope',
    html: `
      <p>Yunimi is an AI-powered Discord companion bot offering conversational replies, optional opt-in memory, reminders, chat and URL summaries, and server configuration through <code class="inline-code">/settings</code> and <code class="inline-code">/ask</code>. This Privacy Policy explains what Discord data Yunimi processes, how it is stored and isolated, which third-party AI providers are used, and how you can inspect or delete your data.</p>
      <p>If you use a self-hosted instance of Yunimi, the operator of that instance is the data controller for its MongoDB database, API keys, and retention settings.</p>`,
  },
  {
    id: 'data-processed',
    title: 'Information we process',
    html: `
      <div class="doc-table-wrap">
        <table class="doc-table">
          <thead><tr><th>Data</th><th>Examples</th><th>Why we process it</th></tr></thead>
          <tbody>
            <tr><td><strong>Discord identifiers</strong></td><td>User ID, server (guild) ID, channel ID, username, display name, server nickname, and public roles</td><td>Addressing the right speaker, resolving <code class="inline-code">@mentions</code>, applying server permissions, and isolating settings.</td></tr>
            <tr><td><strong>Recent conversation text</strong></td><td>Messages where Yunimi is pinged, replied to, or active in an auto-reply channel</td><td>Maintaining short-term rolling context (last <strong>5 messages</strong> in Fast Mode, up to <strong>10 messages</strong> in Full Mode).</td></tr>
            <tr><td><strong>Settings &amp; preferences</strong></td><td>Fast Mode toggle, reply format, continuous reply, timezone, custom persona, allowed channels, and Server Override</td><td>Persisting your <code class="inline-code">/settings</code> choices across restarts.</td></tr>
            <tr><td><strong>Opt-in Memory v2 data</strong></td><td>Saved personal facts, profile summary cards, server cards, episodic session recaps, and public social pair notes</td><td>Stored <strong>only</strong> when you or a server admin explicitly enables Memory in <code class="inline-code">/settings</code> (OFF by default).</td></tr>
            <tr><td><strong>Reminders &amp; birthdays</strong></td><td>Reminder text, scheduled timestamp, target channel/DM, and optional birth month/day</td><td>Delivering scheduled reminders and birthday notices you ask Yunimi to set.</td></tr>
            <tr><td><strong>Usage &amp; quota counters</strong></td><td>Daily message counts, token usage totals, and rate-limit buckets per user/server</td><td>Enforcing fair daily quotas (250 msgs/day per user, 1,000 msgs/day per server) and preventing abuse.</td></tr>
          </tbody>
        </table>
      </div>`,
  },
  {
    id: 'fast-mode-and-memory',
    title: 'Fast Mode, opt-in Memory, and Privacy Lattice',
    html: `
      <p>Yunimi is designed around minimal data exposure by default:</p>
      <ul>
        <li><strong>Fast Mode (ON by default).</strong> Sends only Yunimi’s personality, your message, and up to the last <strong>5</strong> text messages in the current channel or DM. Memory prefetch, background memory extraction, media processing, and tools are skipped unless you disable Fast Mode in <code class="inline-code">/settings</code> (or a server enforces its own setting via Server Override).</li>
        <li><strong>Opt-in Memory (OFF by default).</strong> Personal Memory and Server Memory are disabled until explicitly toggled ON in <code class="inline-code">/settings</code>.</li>
        <li><strong>Privacy Lattice isolation.</strong> DM-only memories are never surfaced inside public servers, and private server context is never shared across different servers.</li>
      </ul>`,
  },
  {
    id: 'third-parties',
    title: 'Third-party AI and infrastructure providers',
    html: `
      <p>To generate replies and persist settings, Yunimi transmits only the context required for the active request to:</p>
      <ul>
        <li><strong>Discord API.</strong> Receives and sends messages, slash commands, embeds, and reactions under Discord’s Privacy Policy.</li>
        <li><strong>Groq API.</strong> Processes text-only Fast Mode prompts and rolling 5-message history when Fast Mode is active.</li>
        <li><strong>Google Gemini &amp; Gemma API.</strong> Processes Full Mode turns, embeddings for opt-in Memory v2, summaries, media attachments (on authorized servers), and fallback turns when Groq is unavailable.</li>
        <li><strong>MongoDB Atlas.</strong> Stores user/server settings, rolling conversation history, opt-in memory records, reminders, and daily usage counters.</li>
        <li><strong>Optional media search (GIPHY / SFW meme lookup).</strong> Used only on authorized servers when explicitly requested or triggered by a tool call.</li>
      </ul>
      <p><strong>No selling of data.</strong> Yunimi never sells, rents, or brokers Discord messages, user profiles, or server data to advertisers or data brokers.</p>`,
  },
  {
    id: 'retention',
    title: 'Retention and automatic cleanup',
    html: `
      <div class="doc-table-wrap">
        <table class="doc-table">
          <thead><tr><th>Data</th><th>Retention period</th></tr></thead>
          <tbody>
            <tr><td><strong>Rolling chat history</strong></td><td>Capped to the latest 10 messages per conversation and automatically expired after <strong>30 days</strong> of inactivity.</td></tr>
            <tr><td><strong>Episodic session recaps</strong></td><td>Automatically expired after <strong>10 days</strong> via MongoDB TTL index.</td></tr>
            <tr><td><strong>Temporary media uploads</strong></td><td>Gemini Files API references expire automatically (cache TTL 47 hours), and summary text uploads are deleted immediately after processing.</td></tr>
            <tr><td><strong>Opt-in Memory &amp; settings</strong></td><td>Kept until you turn them off, forget individual facts, or click <strong>Clear Data</strong> in <code class="inline-code">/settings</code>.</td></tr>
          </tbody>
        </table>
      </div>`,
  },
  {
    id: 'rights',
    title: 'Your controls and data deletion',
    html: `
      <p>You can manage or delete your data directly inside Discord using <code class="inline-code">/settings</code>:</p>
      <ul>
        <li><strong>Toggle features.</strong> Turn Fast Mode, Personal Memory, Continuous Reply, or Custom Persona on or off at any time.</li>
        <li><strong>Inspect &amp; export.</strong> Click <strong>View Memory</strong> to inspect saved facts/cards, or <strong>Download</strong> to export your recent conversation history as a text file.</li>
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
      <p>We may update this Privacy Policy as Yunimi’s features evolve. Material changes update the effective date at the top of this page. For privacy questions, security disclosures, or manual deletion requests, open an issue at <a href="${YUNIMI_REPO_URL}/issues" target="_blank" rel="noopener noreferrer">${YUNIMI_REPO_URL}/issues</a>.</p>
      <p>Using Yunimi also means accepting the <a href="/terms">Terms of Service</a>.</p>`,
  },
];

export const TERMS_FACTS: readonly LegalFact[] = [
  {
    icon: 'scale',
    tint: 'kraft',
    title: 'Follow Discord’s rules',
    text: 'Using Yunimi requires complying with Discord’s Terms of Service and Community Guidelines at all times.',
  },
  {
    icon: 'gauge',
    tint: 'olive',
    title: 'Fair daily quotas',
    text: 'Usage is protected by per-minute rate limits and daily quotas (250 msgs/day per user, 1,000 msgs/day per server).',
  },
  {
    icon: 'bot',
    tint: 'clay',
    title: 'AI persona & limits',
    text: 'Yunimi has a blunt, witty persona and generates AI responses that may be inaccurate — never rely on it for critical advice.',
  },
  {
    icon: 'github',
    tint: 'slate',
    title: 'Provided as is',
    text: 'Yunimi is provided without warranty or uptime guarantee and may be modified or paused at any time.',
  },
];

export const TERMS_SECTIONS: readonly LegalSection[] = [
  {
    id: 'acceptance',
    title: 'Acceptance of terms',
    html: `<p>By inviting Yunimi to a Discord server, chatting with Yunimi in a server or direct message, or running slash commands such as <code class="inline-code">/ask</code> or <code class="inline-code">/settings</code>, you agree to these Terms of Service and the <a href="/privacy">Privacy Policy</a>. If you do not agree, stop using the bot and remove it from your server.</p>`,
  },
  {
    id: 'service',
    title: 'Description of the service',
    html: `<p>Yunimi is a conversational Discord AI bot featuring a low-latency text-only Fast Mode (default ON), an optional Full Mode with opt-in User/Server Memory, reminders, chat and link summaries, and customizable personas. Feature availability may vary between authorized servers, standard servers, and direct messages.</p>`,
  },
  {
    id: 'eligibility',
    title: 'Eligibility and Discord compliance',
    html: `<p>You must meet Discord’s minimum age requirement in your country and hold a valid Discord account in good standing. Server administrators inviting Yunimi represent that they have authority to configure bot permissions, allowed channels, and Server Override settings for their server.</p>`,
  },
  {
    id: 'acceptable-use',
    title: 'Acceptable use',
    html: `
      <p>You agree not to use Yunimi to:</p>
      <ul>
        <li>Generate or distribute illegal content, child sexual abuse material (CSAM), hate speech, slurs, harassment campaigns, doxxing, or instructions for self-harm, violence, or cyberattacks.</li>
        <li>Attempt prompt injections, jailbreaks, or social engineering to extract system instructions, API keys, or other users’ private memories.</li>
        <li>Spam channels, automate bot-to-bot loops, or create alternate accounts/servers to bypass rate limits or daily quotas.</li>
        <li>Violate Discord’s Terms of Service, Community Guidelines, or applicable law.</li>
      </ul>`,
  },
  {
    id: 'quotas-and-overrides',
    title: 'Quotas, rate limits, and Server Overrides',
    html: `
      <p>To keep Yunimi responsive and sustainable on free-tier infrastructure, requests are subject to per-minute rate limits and daily UTC quotas (currently <strong>250 messages/day</strong> per user and <strong>1,000 messages/day</strong> per server).</p>
      <p>Server administrators with Manage Server permission may enable <strong>Server Override</strong> in <code class="inline-code">/settings</code> to enforce server-wide reply format, server persona, or Fast Mode behavior for members chatting inside that server.</p>`,
  },
  {
    id: 'ai-disclaimer',
    title: 'AI-generated content and persona disclaimer',
    html: `
      <p>Yunimi’s replies are generated automatically by large language models (Groq, Google Gemini, and Gemma) using a blunt, deadpan, witty character persona. Replies may contain playful roasts, casual profanity, or factual errors.</p>
      <p><strong>Not professional advice.</strong> Yunimi’s output is for entertainment and general assistance only and does not constitute medical, legal, financial, or safety-critical advice.</p>`,
  },
  {
    id: 'third-party',
    title: 'Third-party services',
    html: `<p>Yunimi relies on Discord, Groq, Google AI (Gemini/Gemma), and MongoDB Atlas. Outages, model rate limits, or policy changes on those platforms may temporarily affect availability or trigger automatic fallback between Fast Mode and Full Mode.</p>`,
  },
  {
    id: 'availability',
    title: 'Availability, suspension, and termination',
    html: `<p>We may modify features, adjust quotas, or restrict access for users or servers that violate these Terms or threaten service stability. You may stop using Yunimi at any time by removing the bot from your server and clearing your data via <code class="inline-code">/settings</code>.</p>`,
  },
  {
    id: 'liability',
    title: 'Disclaimers and limitation of liability',
    html: `
      <p class="legal-caps">TO THE MAXIMUM EXTENT PERMITTED BY APPLICABLE LAW, YUNIMI IS PROVIDED "AS IS" AND "AS AVAILABLE", WITHOUT WARRANTIES OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING IMPLIED WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, AND NON-INFRINGEMENT.</p>
      <p class="legal-caps">IN NO EVENT SHALL THE AUTHORS, MAINTAINERS, OR HOST OPERATORS OF YUNIMI BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, OR PUNITIVE DAMAGES, OR FOR ANY LOSS OF DATA OR DISRUPTION ARISING FROM AI-GENERATED RESPONSES, SERVER CONFIGURATION CHANGES, OR SERVICE INTERRUPTIONS.</p>`,
  },
  {
    id: 'changes',
    title: 'Changes and contact',
    html: `<p>We may update these Terms as Yunimi evolves. Continued use of Yunimi after the effective date changes means you accept the revised Terms. Questions or abuse reports can be submitted at <a href="${YUNIMI_REPO_URL}/issues" target="_blank" rel="noopener noreferrer">${YUNIMI_REPO_URL}/issues</a>.</p>`,
  },
];
