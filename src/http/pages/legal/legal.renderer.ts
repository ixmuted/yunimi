import { HELP_FAQS, HELP_FLOW_NODES, HELP_GUIDES, YUNIMI_INVITE_URL } from './legal.help.js';
import { renderHeroSvg, renderIcon } from './legal.icons.js';
import {
  LEGAL_EFFECTIVE_DATE,
  PRIVACY_FACTS,
  PRIVACY_FAQS,
  PRIVACY_FLOW_NODES,
  PRIVACY_SECTIONS,
  YUNIMI_REPO_URL,
} from './legal.privacy.js';
import { renderLegalScripts } from './legal.scripts.js';
import { getLegalCss } from './legal.styles.js';
import { TERMS_FACTS, TERMS_FAQS, TERMS_FLOW_NODES, TERMS_SECTIONS } from './legal.terms.js';
import type { LegalDocSpec, LegalFlowNode, LegalSection } from './legal.types.js';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function estimateReadMinutes(sections: readonly LegalSection[]): number {
  const words = sections
    .map((s) => s.html.replace(/<[^>]*>/g, ' '))
    .join(' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  return Math.max(1, Math.round(words / 210));
}

/** Injects data-label attributes onto table cells so mobile view renders clean stacked cards. */
function labelTables(html: string): string {
  return html.replace(/<table[\s\S]*?<\/table>/g, (table) => {
    const heads = Array.from(table.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)).map((m) =>
      (m[1] ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim(),
    );
    if (!heads.length) return table;
    return table.replace(/<tr>([\s\S]*?)<\/tr>/g, (row, inner: string) => {
      if (inner.includes('<th')) return row;
      let i = 0;
      const cells = inner.replace(/<td(?![^>]*data-label)([^>]*)>/g, (_m, attrs: string) => {
        const label = heads[i++] ?? '';
        return `<td${attrs}${label ? ` data-label="${escapeHtml(label)}"` : ''}>`;
      });
      return `<tr>${cells}</tr>`;
    });
  });
}

function renderTabs(active: 'help' | 'privacy' | 'terms'): string {
  const tab = (href: string, icon: string, label: string, on: boolean) =>
    `<a href="${href}"${on ? ' aria-current="page"' : ''}>${renderIcon(icon, 15)}<span>${label}</span></a>`;
  return `<nav class="legal-tabs" aria-label="Documentation and legal">
      ${tab('/help', 'book', 'Help Center', active === 'help')}
      ${tab('/privacy', 'shield', 'Privacy Policy', active === 'privacy')}
      ${tab('/terms', 'files', 'Terms of Service', active === 'terms')}
    </nav>`;
}

function renderFlowStrip(title: string, nodes: readonly LegalFlowNode[]): string {
  const items = nodes
    .map((n, idx) => {
      const sep = idx > 0 ? '<div class="df-sep" aria-hidden="true"><span></span></div>' : '';
      return `${sep}
      <div class="df-node${n.dark ? ' is-dark' : ''}" data-tint="${n.tint}">
        <div class="df-node-top">
          <span class="df-icon">${renderIcon(n.icon, 16)}</span>
          <span class="df-kicker">${escapeHtml(n.kicker)}</span>
        </div>
        <div class="df-title">${escapeHtml(n.title)}</div>
        <div class="df-sub">${escapeHtml(n.subtitle)}</div>
      </div>`;
    })
    .join('');

  return `
    <div class="flow-section doc-reveal" data-reveal>
      <p class="flow-label">${escapeHtml(title)}</p>
      <div class="df-wrap is-flow">${items}</div>
    </div>`;
}

function renderLegalDocument(doc: LegalDocSpec, nonce: string): string {
  const minutes = estimateReadMinutes(doc.sections);
  const tocLinks = doc.sections
    .map((s, i) => `<a href="#${s.id}">${i + 1}. ${escapeHtml(s.title)}</a>`)
    .join('');
  const tocBullets = doc.sections
    .map((s, i) => `<li><a href="#${s.id}">${i + 1}. ${escapeHtml(s.title)}</a></li>`)
    .join('');

  const factsHtml = doc.facts
    .map(
      (f) => `
      <div class="legal-fact" data-tint="${f.tint}" role="listitem">
        <span class="tile">${renderIcon(f.icon, 20)}</span>
        <h3>${escapeHtml(f.title)}</h3>
        <p>${escapeHtml(f.text)}</p>
      </div>`,
    )
    .join('');

  const sectionsHtml = doc.sections
    .map(
      (s, i) => `
      <section id="${s.id}" class="legal-sec doc-reveal" data-reveal>
        <div class="legal-num" aria-hidden="true">${i + 1}</div>
        <div class="legal-text">
          <h2>${escapeHtml(s.title)}</h2>
          ${labelTables(s.html)}
        </div>
      </section>`,
    )
    .join('');

  const faqsHtml =
    doc.faqs.length > 0
      ? `
      <section class="faq-wrap doc-reveal" data-reveal aria-label="Quick answers">
        <h2 class="faq-heading">Quick answers</h2>
        <div class="faq-list">
          ${doc.faqs
            .map(
              (faq) => `
            <details class="docs-faq docs-smooth-details">
              <summary><span>${escapeHtml(faq.question)}</span>${renderIcon('chevron-down', 16)}</summary>
              <div class="docs-details-body">${faq.answerHtml}</div>
            </details>`,
            )
            .join('')}
        </div>
      </section>`
      : '';

  const flowHtml =
    doc.flowTitle && doc.flowNodes && doc.flowNodes.length > 0
      ? renderFlowStrip(doc.flowTitle, doc.flowNodes)
      : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <link rel="icon" type="image/svg+xml" href="/logo.svg?v=1">
  <title>${escapeHtml(doc.title)} - Yunimi</title>
  <meta name="description" content="${escapeHtml(doc.lede)}">
  <style nonce="${nonce}">${getLegalCss()}</style>
</head>
<body>
  <a class="skip-link" href="#main-content">Skip to content</a>

  <header class="topbar">
    <a href="/help" class="sb-brand">
      <img src="/logo.svg?v=1" alt="" width="24" height="24">
      <span>Yunimi</span>
    </a>
  </header>

  <main id="main-content" class="page docs-page">
    <nav class="docs-crumbs" aria-label="Breadcrumb">
      <a href="/help">Help</a>
      ${renderIcon('chevron-right', 14)}
      <span aria-current="page">${escapeHtml(doc.title)}</span>
    </nav>

    <header class="docs-head" data-tint="${doc.tint}">
      <span class="docs-logo-badge" aria-hidden="true"><img src="/logo.svg?v=1" alt="" width="34" height="34"></span>
      <div class="docs-head-body">
        <h1>${escapeHtml(doc.title)}</h1>
        <p class="docs-head-sub">${escapeHtml(doc.lede)}</p>
        <div class="docs-head-meta">
          <span class="docs-pill">Legal</span>
          <span>Effective Date: ${LEGAL_EFFECTIVE_DATE}</span>
          <span>${minutes}&nbsp;min read</span>
        </div>
        ${renderTabs(doc.kind)}
      </div>
    </header>

    ${flowHtml}

    <p class="legal-facts-title">In plain English</p>
    <div class="legal-facts doc-reveal" data-reveal role="list">${factsHtml}</div>

    <div class="docs-grid legal">
      <nav class="docs-toc" aria-label="Contents">
        <div class="docs-toc-label">Contents</div>
        ${tocLinks}
      </nav>

      <article class="legal-body">
        <details class="docs-toc-m docs-smooth-details">
          <summary><span>Contents</span>${renderIcon('chevron-down', 16)}</summary>
          <div class="docs-details-body">
            <ul class="docs-toc-bullets">${tocBullets}</ul>
          </div>
        </details>

        ${sectionsHtml}
        ${faqsHtml}

        <div class="legal-contact doc-reveal" data-reveal>
          <div>
            <strong>Questions about this document?</strong>
            <span class="d">Open an issue on the Yunimi repository. Privacy and security reports are welcome there too.</span>
          </div>
          <a href="${YUNIMI_REPO_URL}/issues" target="_blank" rel="noopener noreferrer" class="btn">
            ${renderIcon('github', 14)}
            <span>Open an issue</span>
          </a>
        </div>

        <nav class="doc-pager" aria-label="Related documents">
          <a href="/health" class="doc-pager-card">
            <span class="doc-pager-dir">${renderIcon('activity', 14)} Status</span>
            <span class="doc-pager-title">Service Health</span>
          </a>
          <a href="${doc.other.href}" class="doc-pager-card doc-pager-next">
            <span class="doc-pager-dir">${escapeHtml(doc.other.dir)} ${renderIcon('chevron-right', 14)}</span>
            <span class="doc-pager-title">${escapeHtml(doc.other.title)}</span>
          </a>
        </nav>
      </article>
    </div>
  </main>

  <footer class="page-foot">
    <a href="${YUNIMI_INVITE_URL}" target="_blank" rel="noopener noreferrer">Install</a>
    <a href="/help">Help</a>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/health">Status</a>
    <a href="${YUNIMI_REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub</a>
  </footer>

  ${renderLegalScripts(nonce)}
</body>
</html>`;
}

export function renderPrivacyPolicyPage(nonce: string): string {
  return renderLegalDocument(
    {
      kind: 'privacy',
      title: 'Privacy Policy',
      lede: 'What Yunimi collects on Discord, how Fast Mode and Privacy Lattice protect your chats, how long data is kept, and how you can delete it.',
      tint: 'clay',
      facts: PRIVACY_FACTS,
      flowTitle: 'How your data flows',
      flowNodes: PRIVACY_FLOW_NODES,
      sections: PRIVACY_SECTIONS,
      faqs: PRIVACY_FAQS,
      other: { href: '/terms', title: 'Terms of Service', dir: 'Next' },
    },
    nonce,
  );
}

export function renderTermsOfServicePage(nonce: string): string {
  return renderLegalDocument(
    {
      kind: 'terms',
      title: 'Terms of Service',
      lede: 'The rules, daily quotas, Server Override behavior, and AI persona disclaimers for using Yunimi on Discord.',
      tint: 'kraft',
      facts: TERMS_FACTS,
      flowTitle: 'At a glance',
      flowNodes: TERMS_FLOW_NODES,
      sections: TERMS_SECTIONS,
      faqs: TERMS_FAQS,
      other: { href: '/privacy', title: 'Privacy Policy', dir: 'Also read' },
    },
    nonce,
  );
}

export function renderHelpPage(nonce: string): string {
  const cardsHtml = HELP_GUIDES.map((g) => {
    const search = escapeHtml(`${g.title} ${g.summary} ${g.topics.join(' ')} ${g.keywords}`);
    const topics = g.topics
      .map((item) => `<li>${renderIcon('check-circle', 15)}<span>${escapeHtml(item)}</span></li>`)
      .join('');
    return `
      <article class="guide-card doc-reveal" data-reveal data-tint="${g.tint}" data-guide data-search="${search}">
        <div class="guide-card-top">
          <span class="tile">${renderIcon(g.icon, 20)}</span>
          <span class="docs-pill">${escapeHtml(g.badge)}</span>
        </div>
        <h3>${escapeHtml(g.title)}</h3>
        <p>${escapeHtml(g.summary)}</p>
        <ul>${topics}</ul>
      </article>`;
  }).join('');

  const faqsHtml = HELP_FAQS.map(
    (faq) => `
      <details class="docs-faq docs-smooth-details">
        <summary><span>${escapeHtml(faq.question)}</span>${renderIcon('chevron-down', 16)}</summary>
        <div class="docs-details-body">${faq.answerHtml}</div>
      </details>`,
  ).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <link rel="icon" type="image/svg+xml" href="/logo.svg?v=1">
  <title>Help Center - Yunimi</title>
  <meta name="description" content="How Yunimi works on Discord: Fast Mode, commands, opt-in Memory v2, Server Override, quotas, and privacy.">
  <style nonce="${nonce}">${getLegalCss()}</style>
</head>
<body>
  <a class="skip-link" href="#main-content">Skip to content</a>

  <header class="topbar">
    <a href="/help" class="sb-brand">
      <img src="/logo.svg?v=1" alt="" width="24" height="24">
      <span>Yunimi</span>
    </a>
  </header>

  <main id="main-content" class="page docs-page">
    <section class="docs-hero-split">
      <div>
        <h1 class="docs-title">How Yunimi works on Discord</h1>
        <p class="docs-lede">Fast Mode replies, opt-in Memory v2 with Privacy Lattice isolation, server overrides, and everyday commands — all in one place.</p>
        <div class="docs-search">
          <span class="docs-search-icon" aria-hidden="true">${renderIcon('search', 18)}</span>
          <input id="helpSearchInput" type="search" placeholder="Search guides, commands, quotas…" autocomplete="off" aria-label="Search Yunimi guides">
          <kbd aria-hidden="true">/</kbd>
        </div>
        <div class="docs-hero-cta">
          <a href="${YUNIMI_INVITE_URL}" target="_blank" rel="noopener noreferrer" class="btn primary">
            ${renderIcon('discord', 16)}
            <span>Install Yunimi on Discord</span>
          </a>
          <a href="${YUNIMI_REPO_URL}" target="_blank" rel="noopener noreferrer" class="btn">
            ${renderIcon('github', 15)}
            <span>GitHub</span>
          </a>
        </div>
        ${renderTabs('help')}
      </div>
      <div class="docs-hero-art">${renderHeroSvg()}</div>
    </section>

    ${renderFlowStrip('How every reply is routed', HELP_FLOW_NODES)}

    <section class="help-sec" aria-label="Guides">
      <div class="help-sec-head">
        <h2>Guides &amp; features</h2>
        <span id="helpGuideCount" class="help-count">${HELP_GUIDES.length} of ${HELP_GUIDES.length} guides</span>
      </div>
      <div class="guide-grid">${cardsHtml}</div>
      <div id="helpSearchEmpty" class="help-empty" hidden>No matching guides. Try searching for <strong>fast mode</strong>, <strong>memory</strong>, <strong>server override</strong>, or <strong>quota</strong>.</div>
    </section>

    <section class="faq-wrap doc-reveal" data-reveal aria-label="Frequently asked questions">
      <h2 class="faq-heading">Frequently asked questions</h2>
      <div class="faq-list">${faqsHtml}</div>
    </section>

    <div class="docs-policies doc-reveal" data-reveal>
      <a href="/privacy" class="docs-policy" data-tint="clay">
        <span class="tile">${renderIcon('shield', 20)}</span>
        <div>
          <h3>Privacy Policy</h3>
          <p>What data Yunimi processes, retention TTLs, and how to wipe everything.</p>
        </div>
        ${renderIcon('chevron-right', 18)}
      </a>
      <a href="/terms" class="docs-policy" data-tint="kraft">
        <span class="tile">${renderIcon('files', 20)}</span>
        <div>
          <h3>Terms of Service</h3>
          <p>Daily quotas, Server Override behavior, acceptable use, and AI disclaimers.</p>
        </div>
        ${renderIcon('chevron-right', 18)}
      </a>
    </div>
  </main>

  <footer class="page-foot">
    <a href="${YUNIMI_INVITE_URL}" target="_blank" rel="noopener noreferrer">Install</a>
    <a href="/help">Help</a>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/health">Status</a>
    <a href="${YUNIMI_REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub</a>
  </footer>

  ${renderLegalScripts(nonce)}
</body>
</html>`;
}
