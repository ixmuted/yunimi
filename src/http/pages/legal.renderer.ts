import {
  LEGAL_EFFECTIVE_DATE,
  PRIVACY_FACTS,
  PRIVACY_SECTIONS,
  TERMS_FACTS,
  TERMS_SECTIONS,
  YUNIMI_REPO_URL,
  type LegalFact,
  type LegalSection,
  type LegalTint,
} from './legal.content.js';
import { getLegalCss } from './legal.styles.js';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderIcon(name: string, size = 18): string {
  const paths: Record<string, string> = {
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
    files:
      '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>',
    lock: '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    zap: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
    trash:
      '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>',
    scale:
      '<line x1="12" y1="3" x2="12" y2="21"/><path d="M3 7h18"/><path d="M5 7l-2 7a3 3 0 0 0 6 0l-2-7"/><path d="M19 7l-2 7a3 3 0 0 0 6 0l-2-7"/>',
    gauge: '<path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>',
    bot: '<rect x="3" y="11" width="18" height="10" rx="2"/><circle cx="12" cy="5" r="2"/><path d="M12 7v4"/><line x1="8" y1="16" x2="8" y2="16"/><line x1="16" y1="16" x2="16" y2="16"/>',
    github:
      '<path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="M4.93 4.93l1.41 1.41"/><path d="M17.66 17.66l1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="M6.34 17.66l-1.41 1.41"/><path d="M19.07 4.93l-1.41 1.41"/>',
    'chevron-down': '<polyline points="6 9 12 15 18 9"/>',
    'chevron-right': '<polyline points="9 18 15 12 9 6"/>',
  };
  const inner = paths[name] ?? paths.shield;
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
}

function estimateReadMinutes(sections: readonly LegalSection[]): number {
  const words = sections
    .map((s) => s.html.replace(/<[^>]+>/g, ' '))
    .join(' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  return Math.max(2, Math.round(words / 210));
}

interface LegalDocSpec {
  readonly kind: 'privacy' | 'terms';
  readonly title: string;
  readonly lede: string;
  readonly icon: string;
  readonly tint: LegalTint;
  readonly facts: readonly LegalFact[];
  readonly sections: readonly LegalSection[];
  readonly other: { readonly href: string; readonly title: string; readonly dir: string };
}

function renderLegalHtml(doc: LegalDocSpec, nonce: string): string {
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
        <span class="tile">${renderIcon(f.icon, 19)}</span>
        <h3>${escapeHtml(f.title)}</h3>
        <p>${escapeHtml(f.text)}</p>
      </div>`,
    )
    .join('');

  const sectionsHtml = doc.sections
    .map(
      (s, i) => `
      <section id="${s.id}" class="legal-sec">
        <div class="legal-num" aria-hidden="true">${i + 1}</div>
        <div class="legal-text">
          <h2>${escapeHtml(s.title)}</h2>
          ${s.html}
        </div>
      </section>`,
    )
    .join('');

  const tab = (href: string, icon: string, label: string, active: boolean) =>
    `<a href="${href}"${active ? ' aria-current="page"' : ''}>${renderIcon(icon, 15)}<span>${label}</span></a>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <link rel="icon" type="image/svg+xml" href="/logo.svg?v=1">
  <title>${escapeHtml(doc.title)} — Yunimi</title>
  <meta name="description" content="${escapeHtml(doc.lede)}">
  <style nonce="${nonce}">${getLegalCss()}</style>
</head>
<body>
  <a class="skip-link" href="#main-content">Skip to content</a>

  <header class="topbar">
    <div class="topbar-inner">
      <a href="/privacy" class="brand" aria-label="Yunimi Legal Home">
        <img src="/logo.svg?v=1" alt="" width="28" height="28" class="brand-logo">
        <span>Yunimi</span>
      </a>
      <div class="topbar-actions">
        <button type="button" id="theme-toggle" class="theme-btn" aria-label="Toggle light or dark theme">
          ${renderIcon('sun', 15)}
          <span id="theme-label">Theme</span>
        </button>
      </div>
    </div>
  </header>

  <main id="main-content" class="page">
    <section class="docs-head" data-tint="${doc.tint}">
      <span class="docs-logo-badge" aria-hidden="true"><img src="/logo.svg?v=1" alt="" width="42" height="42"></span>
      <div class="docs-head-body">
        <h1>${escapeHtml(doc.title)}</h1>
        <p class="docs-head-sub">${escapeHtml(doc.lede)}</p>
        <div class="docs-head-meta">
          <span class="docs-pill">Legal</span>
          <span>Effective Date: ${LEGAL_EFFECTIVE_DATE}</span>
          <span>${minutes}&nbsp;min read</span>
        </div>
        <nav class="legal-tabs" aria-label="Legal documents">
          ${tab('/privacy', 'shield', 'Privacy Policy', doc.kind === 'privacy')}
          ${tab('/terms', 'files', 'Terms of Service', doc.kind === 'terms')}
        </nav>
      </div>
    </section>

    <p class="legal-facts-title">In plain English</p>
    <div class="legal-facts" role="list">${factsHtml}</div>

    <div class="docs-grid">
      <nav class="docs-toc" aria-label="Table of contents">
        <div class="docs-toc-label">Contents</div>
        ${tocLinks}
      </nav>

      <article class="legal-body">
        <details class="docs-toc-m">
          <summary><span>Contents</span>${renderIcon('chevron-down', 16)}</summary>
          <ul class="docs-toc-bullets">${tocBullets}</ul>
        </details>

        ${sectionsHtml}

        <div class="legal-contact">
          <div>
            <strong>Questions about this document?</strong>
            <span class="d">Open an issue on the Yunimi GitHub repository. Privacy and security reports are welcome there.</span>
          </div>
          <a href="${YUNIMI_REPO_URL}/issues" target="_blank" rel="noopener noreferrer" class="btn">
            ${renderIcon('github', 15)}
            <span>Open an issue</span>
          </a>
        </div>

        <nav class="doc-pager" aria-label="Related legal document">
          <a href="/health" class="doc-pager-card">
            <span class="doc-pager-dir">Service status</span>
            <span class="doc-pager-title">Bot Health</span>
          </a>
          <a href="${doc.other.href}" class="doc-pager-card doc-pager-next">
            <span class="doc-pager-dir">${escapeHtml(doc.other.dir)} ${renderIcon('chevron-right', 14)}</span>
            <span class="doc-pager-title">${escapeHtml(doc.other.title)}</span>
          </a>
        </nav>
      </article>
    </div>
  </main>

  <footer class="site-foot">
    <span>Yunimi Discord Bot • Effective ${LEGAL_EFFECTIVE_DATE}</span>
    <span>
      <a href="/privacy">Privacy Policy</a> &middot;
      <a href="/terms">Terms of Service</a> &middot;
      <a href="${YUNIMI_REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub</a>
    </span>
  </footer>

  <script nonce="${nonce}">
    (function () {
      var root = document.documentElement;
      var saved = null;
      try { saved = localStorage.getItem('yunimi-theme'); } catch (e) {}
      var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      var isDark = saved ? saved === 'dark' : prefersDark;
      function apply(dark) {
        root.classList.toggle('dark', dark);
        var label = document.getElementById('theme-label');
        if (label) label.textContent = dark ? 'Light' : 'Dark';
      }
      apply(isDark);
      var btn = document.getElementById('theme-toggle');
      if (btn) {
        btn.addEventListener('click', function () {
          isDark = !isDark;
          apply(isDark);
          try { localStorage.setItem('yunimi-theme', isDark ? 'dark' : 'light'); } catch (e) {}
        });
      }
    })();
  </script>
</body>
</html>`;
}

export function renderPrivacyPolicyPage(nonce: string): string {
  return renderLegalHtml(
    {
      kind: 'privacy',
      title: 'Privacy Policy',
      lede: 'What Yunimi processes on Discord, how opt-in Memory and DM isolation work, how long data is kept, and how to delete it.',
      icon: 'shield',
      tint: 'clay',
      facts: PRIVACY_FACTS,
      sections: PRIVACY_SECTIONS,
      other: { href: '/terms', title: 'Terms of Service', dir: 'Next' },
    },
    nonce,
  );
}

export function renderTermsOfServicePage(nonce: string): string {
  return renderLegalHtml(
    {
      kind: 'terms',
      title: 'Terms of Service',
      lede: 'The rules, daily quotas, AI persona disclaimers, and guidelines for using Yunimi in Discord servers and DMs.',
      icon: 'files',
      tint: 'kraft',
      facts: TERMS_FACTS,
      sections: TERMS_SECTIONS,
      other: { href: '/privacy', title: 'Privacy Policy', dir: 'Also read' },
    },
    nonce,
  );
}
