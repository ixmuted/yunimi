import { YUNIMI_REPO_URL } from './legal.privacy.js';
import type { LegalFact, LegalFaqItem, LegalFlowNode, LegalSection } from './legal.types.js';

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
    text: 'Usage is protected by per-minute rate limits and daily quotas (500 msgs/day per user, 1,000 msgs/day per server).',
  },
  {
    icon: 'bot',
    tint: 'clay',
    title: 'AI persona & limits',
    text: 'Yunimi has a sweet, flirty girlfriend persona and generates AI responses that can be wrong — never rely on it for critical advice.',
  },
  {
    icon: 'github',
    tint: 'slate',
    title: 'Provided as is',
    text: 'Yunimi is provided without warranty or uptime guarantee and may be updated, rate-limited, or paused anytime.',
  },
];

export const TERMS_FLOW_NODES: readonly LegalFlowNode[] = [
  {
    icon: 'gauge',
    tint: 'olive',
    kicker: 'User Quota',
    title: '500 messages / day',
    subtitle:
      'Per-user daily UTC quota plus per-minute burst protection so chat stays fast for everyone.',
  },
  {
    icon: 'sliders',
    tint: 'clay',
    kicker: 'Server Controls',
    title: '1,000 msgs / day & Override',
    subtitle:
      'Admins can restrict allowed channels and enforce Server Override for reply style, persona, and Fast Mode.',
    dark: true,
  },
  {
    icon: 'shield-check',
    tint: 'kraft',
    kicker: 'Safety & Conduct',
    title: 'Zero Abuse Policy',
    subtitle:
      'No CSAM, hate speech, harassment campaigns, jailbreak exploitation, or quota evasion.',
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
    html: `<p>Yunimi is a conversational Discord AI bot featuring a low-latency text-only Fast Mode (default ON), an optional Full Mode with opt-in User/Server Memory, reminders, chat and link summaries, and customizable personas. Available tools and media capabilities may vary between authorized servers, standard servers, and direct messages.</p>`,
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
      <p>Use Yunimi responsibly and lawfully. You agree not to use Yunimi to:</p>
      <ul>
        <li>Generate or distribute illegal content, child sexual abuse material (CSAM), hate speech, slurs, targeted harassment campaigns, doxxing, or instructions for self-harm, violence, or cyberattacks.</li>
        <li>Attempt prompt injections, jailbreaks, or social engineering to extract system instructions, API keys, or other users’ private memories.</li>
        <li>Spam channels, automate bot-to-bot loops, or create alternate accounts or servers to evade rate limits or daily quotas.</li>
        <li>Violate Discord’s Terms of Service, Community Guidelines, or applicable law.</li>
      </ul>`,
  },
  {
    id: 'quotas-and-overrides',
    title: 'Quotas, rate limits, and Server Overrides',
    html: `
      <p>To keep Yunimi fast and reliable for everyone, requests are subject to per-minute rate limits and daily UTC quotas (currently <strong>500 messages/day</strong> per user and <strong>1,000 messages/day</strong> per server).</p>
      <p>Server administrators with Manage Server permission may enable <strong>Server Override</strong> in <code class="inline-code">/settings</code> to enforce server-wide reply format, server persona, or Fast Mode behavior for members chatting inside that server.</p>
      <div class="doc-callout">
        <div class="doc-callout-icon" aria-hidden="true">i</div>
        <div>
          <div class="doc-callout-title">How Server Override interacts with Fast Mode</div>
          <div class="doc-callout-text">When Server Override is ON, the server’s Fast Mode toggle always overrides individual user Fast Mode preferences inside that server. Outside that server (or in DMs), your personal setting applies.</div>
        </div>
      </div>`,
  },
  {
    id: 'ai-disclaimer',
    title: 'AI-generated content and persona disclaimer',
    html: `
      <p>Yunimi’s replies are generated automatically by large language models (Groq, Google Gemini, and Gemma) using a sweet, affectionate, flirty girlfriend persona. Replies are for entertainment and companionship and may include factual mistakes.</p>
      <p><strong>Not professional advice.</strong> Yunimi’s output is for entertainment and general assistance only and never constitutes medical, legal, financial, or safety-critical advice.</p>`,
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

export const TERMS_FAQS: readonly LegalFaqItem[] = [
  {
    question: 'What is Yunimi’s personality like?',
    answerHtml:
      'Yunimi uses a super sweet, affectionate, constantly flirty girlfriend persona designed for warm, playful companionship while still blocking slurs, hate speech, explicit NSFW/CSAM, and self-harm/violence assistance. Server admins can also set a custom Server Persona in <code class="inline-code">/settings</code>.',
  },
  {
    question: 'What happens when I hit the daily quota?',
    answerHtml:
      'Yunimi notifies you with the exact countdown until the <strong>00:00 UTC</strong> reset. No data is lost, and chatting resumes automatically once the daily window resets.',
  },
  {
    question: 'Can a server admin restrict Yunimi to specific channels?',
    answerHtml:
      'Yes. Anyone with Manage Server permission can run <code class="inline-code">/settings</code> → <strong>Server Settings</strong> → <strong>Page 2</strong> and pick allowed channels or toggle channel auto-reply.',
  },
];
