/**
 * Krix-faithful warm editorial stylesheet for Yunimi's standalone legal pages.
 * - Uses system color-scheme automatically via @media (prefers-color-scheme: dark)
 * - Removes blue mobile tap overlay (-webkit-tap-highlight-color: transparent)
 * - Includes smooth scroll-reveal, active TOC scroll-spy, smooth <details>,
 *   visual flow cards, callouts, FAQ accordions, and mobile card tables.
 */
export function getLegalCss(): string {
  return `
:root {
  --font-sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --font-serif: ui-serif, "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, Cambria, "Times New Roman", serif;
  --font-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;

  --bg: #faf9f5;
  --bg-side: #f5f4ed;
  --fg: #141413;
  --fg-2: #3d3d3a;
  --fg-3: #73726c;
  --bg-surface-0: #ffffff;
  --bg-surface-1: #faf9f5;
  --bg-surface-2: #f0eee6;
  --bg-surface-3: #e8e6dc;
  --hover: rgba(31, 30, 29, 0.05);
  --active: rgba(31, 30, 29, 0.08);
  --border-subtle: rgba(31, 30, 29, 0.1);
  --border-medium: rgba(31, 30, 29, 0.18);

  --accent: #c6613f;
  --accent-hover: #b4553a;
  --accent-soft: rgba(198, 97, 63, 0.1);

  --t-clay: #b4553a; --t-clay-bg: rgba(198, 97, 63, 0.13);
  --t-olive: #5b6f43; --t-olive-bg: rgba(120, 140, 93, 0.18);
  --t-sky: #3b73a3; --t-sky-bg: rgba(106, 155, 204, 0.18);
  --t-kraft: #8f6234; --t-kraft-bg: rgba(212, 162, 127, 0.26);
  --t-fig: #7a4768; --t-fig-bg: rgba(150, 90, 130, 0.14);
  --t-cactus: #2f7260; --t-cactus-bg: rgba(61, 122, 106, 0.15);
  --t-slate: #4f4e49; --t-slate-bg: rgba(85, 84, 79, 0.12);

  --shadow-sm: 0 1px 2px rgba(20, 20, 19, 0.04);
  --shadow-md: 0 4px 20px rgba(20, 20, 19, 0.05);
  --radius-sm: 6px;
  --radius-md: 8px;
  --radius-lg: 12px;
  --radius-xl: 16px;
  --radius-full: 9999px;
  color-scheme: light;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #262624;
    --bg-side: #1f1e1d;
    --fg: #faf9f5;
    --fg-2: #dedcd1;
    --fg-3: #9c9a92;
    --bg-surface-0: #30302e;
    --bg-surface-1: #2b2b29;
    --bg-surface-2: #3a3938;
    --bg-surface-3: #454443;
    --hover: rgba(250, 249, 245, 0.05);
    --active: rgba(250, 249, 245, 0.09);
    --border-subtle: rgba(222, 220, 209, 0.1);
    --border-medium: rgba(222, 220, 209, 0.2);

    --accent: #d97757;
    --accent-hover: #e58a6b;
    --accent-soft: rgba(217, 119, 87, 0.14);

    --t-clay: #e8957a; --t-clay-bg: rgba(217, 119, 87, 0.18);
    --t-olive: #a9bf8b; --t-olive-bg: rgba(120, 140, 93, 0.24);
    --t-sky: #8fbbe3; --t-sky-bg: rgba(106, 155, 204, 0.22);
    --t-kraft: #e6bc98; --t-kraft-bg: rgba(212, 162, 127, 0.2);
    --t-fig: #cfa3c1; --t-fig-bg: rgba(150, 90, 130, 0.26);
    --t-cactus: #82c9b5; --t-cactus-bg: rgba(61, 122, 106, 0.28);
    --t-slate: #c9c7bd; --t-slate-bg: rgba(222, 220, 209, 0.1);

    --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.3);
    --shadow-md: 0 4px 20px rgba(0, 0, 0, 0.25);
    color-scheme: dark;
  }
}

[data-tint="clay"] { --t: var(--t-clay); --tb: var(--t-clay-bg); }
[data-tint="olive"] { --t: var(--t-olive); --tb: var(--t-olive-bg); }
[data-tint="sky"] { --t: var(--t-sky); --tb: var(--t-sky-bg); }
[data-tint="kraft"] { --t: var(--t-kraft); --tb: var(--t-kraft-bg); }
[data-tint="fig"] { --t: var(--t-fig); --tb: var(--t-fig-bg); }
[data-tint="cactus"] { --t: var(--t-cactus); --tb: var(--t-cactus-bg); }
[data-tint="slate"] { --t: var(--t-slate); --tb: var(--t-slate-bg); }

*, *::before, *::after {
  box-sizing: border-box;
  margin: 0;
  padding: 0;
  -webkit-tap-highlight-color: transparent;
}
html {
  font-family: var(--font-sans);
  font-size: 15px;
  line-height: 1.5;
  background: var(--bg);
  color: var(--fg);
  -webkit-font-smoothing: antialiased;
  -webkit-text-size-adjust: 100%;
  scroll-behavior: smooth;
  overflow-x: clip;
}
body {
  min-height: 100vh;
  min-height: 100dvh;
  background: var(--bg);
  color: var(--fg);
  overflow-x: clip;
  width: 100%;
}
a { color: inherit; text-decoration: none; }
button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; }
h1, h2, h3 { font-weight: 500; line-height: 1.25; }
code { font-family: var(--font-mono); }
::selection { background: var(--accent-soft); }
:focus:not(:focus-visible) { outline: none; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 6px; }
* { scrollbar-width: thin; scrollbar-color: var(--border-medium) transparent; }

.skip-link {
  position: absolute;
  left: -9999px;
  top: 12px;
  padding: 8px 14px;
  border-radius: var(--radius-md);
  background: var(--fg);
  color: var(--bg);
  font-size: 13.5px;
  font-weight: 500;
  z-index: 300;
}
.skip-link:focus { left: 16px; }

/* Minimal Krix-style topbar (no glass overlay, no theme toggle button) */
.topbar {
  position: sticky;
  top: 0;
  z-index: 100;
  height: 52px;
  padding: 0 20px;
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  background: var(--bg);
  border-bottom: 1px solid var(--border-subtle);
}
.sb-brand {
  grid-column: 2;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-family: var(--font-serif);
  font-size: 20px;
  letter-spacing: -0.01em;
  color: var(--fg);
  transition: opacity 0.16s ease;
}
.sb-brand:hover { opacity: 0.85; }
.sb-brand img {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: block;
  flex-shrink: 0;
}

/* Main page shell matching Krix docs-page */
.page.docs-page {
  max-width: 1180px;
  margin: 0 auto;
  padding: 40px 28px 72px;
}
.docs-page *, .docs-page *::before, .docs-page *::after { min-width: 0; }
.docs-page code, .docs-page .inline-code { overflow-wrap: anywhere; }

/* Breadcrumb */
.docs-crumbs {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 18px;
  font-size: 13.5px;
  color: var(--fg-3);
}
.docs-crumbs a { transition: color 0.14s ease; }
.docs-crumbs a:hover { color: var(--fg); }
.docs-crumbs span[aria-current="page"] { color: var(--fg-2); }

/* Krix-exact header */
.docs-head {
  display: flex;
  gap: 20px;
  align-items: flex-start;
  padding-bottom: 32px;
  margin-bottom: 8px;
  border-bottom: 1px solid var(--border-subtle);
}
.docs-logo-badge {
  width: 44px;
  height: 44px;
  border-radius: 13px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: #141413;
  border: 1px solid rgba(250, 249, 245, 0.14);
  flex-shrink: 0;
  padding: 4px;
  overflow: hidden;
}
.docs-logo-badge img {
  width: 100%;
  height: 100%;
  display: block;
  border-radius: 8px;
}
.docs-head-body { flex: 1; }
.docs-head h1 {
  font-family: var(--font-serif);
  font-weight: 400;
  font-size: clamp(30px, 4.4vw, 46px);
  line-height: 1.08;
  letter-spacing: -0.025em;
  text-wrap: balance;
}
.docs-head-sub {
  margin-top: 12px;
  max-width: 64ch;
  font-size: 17px;
  line-height: 1.6;
  color: var(--fg-2);
}
.docs-head-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 14px;
  margin-top: 18px;
  font-size: 13.5px;
  color: var(--fg-3);
}
.docs-pill {
  display: inline-flex;
  align-items: center;
  padding: 3px 11px;
  border-radius: var(--radius-full);
  font-size: 12.5px;
  font-weight: 500;
  background: var(--tb, var(--bg-surface-2));
  color: var(--t, var(--fg-2));
  white-space: nowrap;
}

/* Segmented legal tabs */
.legal-tabs {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 22px;
  padding: 4px;
  border-radius: 12px;
  background: var(--bg-surface-2);
}
.legal-tabs a {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 14px;
  border-radius: 9px;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--fg-2);
  white-space: nowrap;
  transition: background-color 0.16s ease, color 0.16s ease, box-shadow 0.16s ease;
}
.legal-tabs a:hover { color: var(--fg); background: var(--hover); }
.legal-tabs a[aria-current="page"] {
  background: var(--bg-surface-0);
  color: var(--fg);
  box-shadow: var(--shadow-sm);
}

/* Scroll reveal animation (Krix smooth cubic-bezier) */
.doc-reveal {
  opacity: 0;
  transform: translateY(14px);
  transition: opacity 0.52s cubic-bezier(0.22, 1, 0.36, 1), transform 0.56s cubic-bezier(0.22, 1, 0.36, 1);
}
.doc-reveal.is-visible {
  opacity: 1;
  transform: none;
}

/* Visual Architecture / Flow Strip (Krix df-wrap) */
.flow-section { margin-top: 28px; }
.flow-label {
  font-size: 14px;
  color: var(--fg-3);
  margin-bottom: 12px;
}
.df-wrap.is-flow {
  display: flex;
  align-items: stretch;
  gap: 0;
  padding: 16px;
  border-radius: 18px;
  background: var(--bg-surface-1);
  border: 1px solid var(--border-subtle);
}
.df-node {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 16px 18px;
  border-radius: 14px;
  background: var(--bg-surface-0);
  border: 1px solid var(--border-subtle);
  transition: border-color 0.18s ease, transform 0.22s cubic-bezier(0.22, 1, 0.36, 1);
}
.df-node:hover { border-color: var(--border-medium); transform: translateY(-2px); }
.df-node.is-dark {
  background: #141413;
  border-color: rgba(250, 249, 245, 0.14);
  color: #faf9f5;
}
.df-node.is-dark .df-title { color: #faf9f5; }
.df-node.is-dark .df-sub { color: #b8b6ad; }
.df-node.is-dark .df-kicker { color: #d97757; }
.df-node.is-dark .df-icon { background: rgba(217, 119, 87, 0.16); color: #e8957a; }
.df-node-top { display: flex; align-items: center; gap: 9px; margin-bottom: 4px; }
.df-icon {
  width: 30px;
  height: 30px;
  border-radius: 9px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--t, var(--accent));
  background: var(--tb, var(--accent-soft));
}
.df-kicker {
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--fg-3);
}
.df-title { font-size: 15px; font-weight: 600; line-height: 1.3; color: var(--fg); }
.df-sub { font-size: 13.5px; line-height: 1.5; color: var(--fg-3); }
.df-sep {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  flex-shrink: 0;
}
.df-sep span {
  display: block;
  width: 100%;
  height: 1.5px;
  background: linear-gradient(90deg, var(--border-medium), var(--accent), var(--border-medium));
}

/* Plain English 4-card strip */
.legal-facts-title { margin-top: 32px; font-size: 14px; color: var(--fg-3); }
.legal-facts {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0;
  margin-top: 12px;
  border: 1px solid var(--border-subtle);
  border-radius: 20px;
  background: var(--bg-surface-0);
  overflow: hidden;
}
.legal-fact {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 22px;
  border-left: 1px solid var(--border-subtle);
  transition: background-color 0.18s ease;
}
.legal-fact:hover { background: var(--hover); }
.legal-fact:first-child { border-left: 0; }
.tile {
  width: 40px;
  height: 40px;
  border-radius: 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--t, var(--fg));
  background: var(--tb, var(--bg-surface-2));
}
.legal-fact h3 {
  font-family: var(--font-serif);
  font-size: 18px;
  font-weight: 500;
  line-height: 1.25;
}
.legal-fact p { font-size: 14px; line-height: 1.6; color: var(--fg-3); }

/* 2-column legal grid (sticky TOC + body) */
.docs-grid.legal {
  display: grid;
  grid-template-columns: 230px minmax(0, 1fr);
  gap: 56px;
  align-items: start;
  margin-top: 36px;
}
.docs-toc {
  position: sticky;
  top: 76px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.docs-toc-label {
  font-size: 12px;
  font-weight: 500;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--fg-3);
  margin-bottom: 8px;
  padding-left: 12px;
}
.docs-toc a {
  display: block;
  padding: 6px 12px;
  border-left: 2px solid transparent;
  border-radius: 0 8px 8px 0;
  font-size: 13.5px;
  line-height: 1.4;
  color: var(--fg-3);
  transition: color 0.16s ease, background-color 0.16s ease, border-color 0.16s ease;
}
.docs-toc a:hover { color: var(--fg); background: var(--hover); }
.docs-toc a[aria-current="true"] {
  color: var(--fg);
  font-weight: 500;
  border-left-color: var(--accent);
  background: var(--accent-soft);
}

/* Mobile smooth <details> TOC */
.docs-toc-m {
  display: none;
  margin-bottom: 12px;
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  background: var(--bg-surface-0);
}
.docs-toc-m summary {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 13px 16px;
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
}
.docs-toc-m summary::-webkit-details-marker { display: none; }
.docs-toc-m summary svg { transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1); color: var(--fg-3); }
.docs-toc-m[open] summary svg { transform: rotate(180deg); }
.docs-toc-bullets {
  list-style: none;
  padding: 0 16px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 14px;
  color: var(--fg-2);
}
.docs-toc-bullets a { display: block; padding: 2px 0; transition: color 0.14s ease; }
.docs-toc-bullets a:hover { color: var(--accent); }

/* Numbered legal sections */
.legal-body { display: flex; flex-direction: column; }
.legal-sec {
  scroll-margin-top: 76px;
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr);
  gap: 0 8px;
  padding: 36px 0;
  border-top: 1px solid var(--border-subtle);
}
.legal-sec:first-of-type { border-top: 0; padding-top: 0; }
.legal-num {
  font-family: var(--font-serif);
  font-size: 30px;
  line-height: 1.1;
  color: var(--accent);
}
.legal-sec h2 {
  font-family: var(--font-serif);
  font-weight: 400;
  font-size: clamp(22px, 2.6vw, 28px);
  line-height: 1.2;
  letter-spacing: -0.016em;
  margin-bottom: 14px;
}
.legal-text p, .legal-text li {
  font-size: 15.5px;
  line-height: 1.75;
  color: var(--fg-2);
  max-width: 68ch;
}
.legal-text p + p { margin-top: 12px; }
.legal-text ul { margin: 14px 0 0 20px; display: flex; flex-direction: column; gap: 10px; }
.legal-text li::marker { color: var(--accent); }
.legal-text strong { color: var(--fg); font-weight: 600; }
.legal-text a {
  color: var(--fg);
  text-decoration: underline;
  text-decoration-color: var(--accent);
  text-underline-offset: 3px;
  transition: color 0.14s ease;
}
.legal-text a:hover { color: var(--accent); }
.legal-body .inline-code {
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  font-size: 0.86em;
  color: var(--fg);
}
.legal-caps { font-size: 13.5px !important; letter-spacing: 0.01em; color: var(--fg-3) !important; }

/* Callouts */
.doc-callout {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  margin-top: 16px;
  padding: 14px 16px;
  border-radius: 14px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface-0);
  max-width: 68ch;
}
.doc-callout-icon {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--t-clay);
  background: var(--t-clay-bg);
}
.doc-callout-tip .doc-callout-icon { color: var(--t-olive); background: var(--t-olive-bg); }
.doc-callout-title { font-size: 14px; font-weight: 600; color: var(--fg); margin-bottom: 3px; }
.doc-callout-text { font-size: 14px; line-height: 1.6; color: var(--fg-2); }

/* Tables + mobile card transform */
.doc-table-wrap {
  margin-top: 16px;
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  overflow-x: auto;
  background: var(--bg-surface-0);
}
.doc-table { width: 100%; border-collapse: collapse; font-size: 14px; }
.doc-table th {
  padding: 12px 16px;
  text-align: left;
  font-size: 13px;
  font-weight: 500;
  color: var(--fg-3);
  background: var(--bg-surface-1);
  border-bottom: 1px solid var(--border-subtle);
  white-space: nowrap;
}
.doc-table td {
  padding: 14px 16px;
  vertical-align: top;
  line-height: 1.65;
  color: var(--fg-2);
  border-bottom: 1px solid var(--border-subtle);
}
.doc-table tbody tr:last-child td { border-bottom: 0; }
.doc-table td:first-child { color: var(--fg); }

/* Smooth FAQ accordion */
.faq-wrap {
  margin-top: 8px;
  padding-top: 32px;
  border-top: 1px solid var(--border-subtle);
}
.faq-heading {
  font-family: var(--font-serif);
  font-weight: 400;
  font-size: clamp(22px, 2.5vw, 26px);
  margin-bottom: 14px;
}
.faq-list { display: flex; flex-direction: column; gap: 10px; }
.docs-faq {
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  background: var(--bg-surface-0);
  transition: border-color 0.16s ease;
}
.docs-faq:hover { border-color: var(--border-medium); }
.docs-faq summary {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 15px 18px;
  font-size: 15px;
  font-weight: 500;
  color: var(--fg);
  cursor: pointer;
}
.docs-faq summary::-webkit-details-marker { display: none; }
.docs-faq summary svg { flex-shrink: 0; color: var(--fg-3); transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1); }
.docs-faq[open] summary svg { transform: rotate(180deg); color: var(--accent); }
.docs-faq .docs-details-body {
  padding: 0 18px 16px;
  font-size: 14.5px;
  line-height: 1.68;
  color: var(--fg-2);
}

/* Contact & pager */
.legal-contact {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-top: 32px;
  padding: 24px;
  border-radius: 18px;
  background: var(--bg-surface-2);
}
.legal-contact strong {
  display: block;
  font-family: var(--font-serif);
  font-size: 20px;
  font-weight: 500;
}
.legal-contact span.d {
  display: block;
  margin-top: 4px;
  font-size: 14px;
  color: var(--fg-3);
  max-width: 52ch;
}
.btn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 36px;
  padding: 0 14px;
  border-radius: 10px;
  border: 1px solid var(--border-medium);
  background: var(--bg-surface-0);
  color: var(--fg);
  font-size: 13.5px;
  font-weight: 500;
  transition: background-color 0.15s ease, border-color 0.15s ease, transform 0.18s cubic-bezier(0.22, 1, 0.36, 1);
}
.btn:hover { border-color: var(--accent); transform: translateY(-1px); }
.btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #ffffff;
  font-weight: 600;
}
.btn.primary:hover {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
  color: #ffffff;
}
.docs-hero-cta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-top: 20px;
}

.doc-pager {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  margin-top: 32px;
}
.doc-pager-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 18px 20px;
  border: 1px solid var(--border-subtle);
  border-radius: 16px;
  background: var(--bg-surface-0);
  transition: border-color 0.16s ease, transform 0.2s cubic-bezier(0.22, 1, 0.36, 1);
}
.doc-pager-card:hover { border-color: var(--accent); transform: translateY(-2px); }
.doc-pager-next { text-align: right; align-items: flex-end; }
.doc-pager-dir { display: inline-flex; align-items: center; gap: 4px; font-size: 13px; color: var(--fg-3); }
.doc-pager-title { font-family: var(--font-serif); font-size: 18px; line-height: 1.3; color: var(--fg); }

/* Krix-style quiet footer */
.page-foot {
  max-width: 1180px;
  margin: 0 auto;
  padding: 20px 28px 40px;
  border-top: 1px solid var(--border-subtle);
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px 22px;
  font-size: 13px;
  color: var(--fg-3);
}
.page-foot a { transition: color 0.14s ease; }
.page-foot a:hover { color: var(--fg); }

@media (max-width: 960px) {
  .page.docs-page { padding: 28px 20px 64px; }
  .docs-grid.legal { grid-template-columns: minmax(0, 1fr); gap: 0; margin-top: 18px; }
  .docs-grid.legal > .docs-toc { display: none; }
  .docs-grid.legal .docs-toc-m { display: block; margin-bottom: 18px; }
  .legal-facts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .legal-fact:nth-child(3) { border-left: 0; }
  .legal-fact:nth-child(n+3) { border-top: 1px solid var(--border-subtle); }
  .df-wrap.is-flow { flex-direction: column; padding: 14px; }
  .df-sep { width: 100%; height: 18px; }
  .df-sep span { width: 1.5px; height: 100%; background: linear-gradient(180deg, var(--border-medium), var(--accent), var(--border-medium)); }
}

@media (max-width: 640px) {
  .page.docs-page { padding: 24px 18px 56px; }
  .docs-head { gap: 14px; }
  .docs-head-sub { font-size: 16px; }
  .doc-pager, .legal-facts { grid-template-columns: minmax(0, 1fr); }
  .legal-fact, .legal-fact:nth-child(3) { border-left: 0; }
  .legal-fact:nth-child(n+2) { border-top: 1px solid var(--border-subtle); }
  .legal-sec { grid-template-columns: minmax(0, 1fr); padding: 28px 0; }
  .legal-num { font-size: 22px; margin-bottom: 4px; }
  .doc-pager-next { text-align: left; align-items: flex-start; }
  .legal-contact { padding: 18px; }
  .legal-tabs a, .btn { min-height: 40px; }
  .doc-table-wrap { border: 0; background: transparent; overflow: visible; }
  .doc-table, .doc-table tbody, .doc-table tr, .doc-table td { display: block; width: 100%; }
  .doc-table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); }
  .doc-table tr { margin-bottom: 12px; padding: 4px 14px; border: 1px solid var(--border-subtle); border-radius: 14px; background: var(--bg-surface-0); }
  .doc-table td { padding: 10px 0; border-bottom: 1px solid var(--border-subtle); }
  .doc-table td:last-child { border-bottom: 0; }
  .doc-table td[data-label]::before { content: attr(data-label); display: block; margin-bottom: 3px; font-size: 12.5px; color: var(--fg-3); }
}


/* Krix-style Help Hero & animated SVG */
.docs-hero-split {
  display: grid;
  grid-template-columns: minmax(0, 1.25fr) minmax(0, 0.75fr);
  gap: 36px;
  align-items: center;
  padding: 6px 0 34px;
  border-bottom: 1px solid var(--border-subtle);
}
.docs-title {
  font-family: var(--font-serif);
  font-weight: 400;
  font-size: clamp(34px, 5vw, 52px);
  line-height: 1.07;
  letter-spacing: -0.026em;
  text-wrap: balance;
}
.docs-lede {
  margin-top: 14px;
  max-width: 56ch;
  font-size: clamp(16px, 1.55vw, 17.5px);
  line-height: 1.62;
  color: var(--fg-2);
}
.docs-search {
  position: relative;
  margin-top: 24px;
  max-width: 500px;
}
.docs-search-icon {
  position: absolute;
  left: 16px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--fg-3);
  display: inline-flex;
  pointer-events: none;
}
.docs-search input {
  width: 100%;
  height: 50px;
  padding: 0 50px 0 46px;
  font-size: 16px;
  border-radius: 15px;
  border: 1px solid var(--border-medium);
  background: var(--bg-surface-0);
  color: var(--fg);
  transition: border-color 0.16s ease, box-shadow 0.16s ease;
}
.docs-search input::placeholder { color: var(--fg-3); }
.docs-search input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 4px var(--accent-soft);
  outline: none;
}
.docs-search kbd {
  position: absolute;
  right: 14px;
  top: 50%;
  transform: translateY(-50%);
  min-width: 24px;
  height: 24px;
  padding: 0 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--fg-3);
  border: 1px solid var(--border-medium);
  border-bottom-width: 2px;
  border-radius: 6px;
  background: var(--bg-surface-1);
}
.docs-hero-art { display: flex; justify-content: center; align-items: center; }
.doc-hero-svg { width: 100%; max-width: 270px; height: auto; display: block; }
@keyframes doc-dash { to { stroke-dashoffset: -36; } }
@keyframes doc-pulse-anim { 0%, 100% { opacity: 1; } 50% { opacity: 0.55; } }
.doc-flow-line { animation: doc-dash 2.8s linear infinite; }
.doc-pulse { animation: doc-pulse-anim 3.2s ease-in-out infinite; }

/* Help guide cards */
.help-sec { margin-top: 40px; }
.help-sec-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 16px;
}
.help-sec-head h2 {
  font-family: var(--font-serif);
  font-weight: 400;
  font-size: clamp(22px, 2.6vw, 28px);
}
.help-count { font-size: 13.5px; color: var(--fg-3); }
.guide-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
.guide-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 22px 24px;
  border-radius: 18px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface-0);
  transition: border-color 0.18s ease, transform 0.22s cubic-bezier(0.22, 1, 0.36, 1), box-shadow 0.22s ease;
}
.guide-card:hover {
  border-color: var(--border-medium);
  transform: translateY(-2px);
  box-shadow: var(--shadow-md);
}
.guide-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.guide-card h3 {
  font-family: var(--font-serif);
  font-size: 20px;
  font-weight: 500;
  line-height: 1.25;
}
.guide-card p { font-size: 14.5px; line-height: 1.62; color: var(--fg-2); }
.guide-card ul {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 7px;
  margin-top: 4px;
  padding-top: 12px;
  border-top: 1px solid var(--border-subtle);
}
.guide-card li {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--fg-3);
}
.guide-card li svg { flex-shrink: 0; margin-top: 2px; color: var(--t, var(--accent)); }
.help-empty {
  padding: 28px;
  text-align: center;
  border-radius: 16px;
  border: 1px dashed var(--border-medium);
  color: var(--fg-3);
  font-size: 14.5px;
}

/* Policy footer cards on Help page */
.docs-policies {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  margin-top: 36px;
}
.docs-policy {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 20px 22px;
  border-radius: 18px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface-0);
  transition: border-color 0.18s ease, transform 0.22s cubic-bezier(0.22, 1, 0.36, 1);
}
.docs-policy:hover { border-color: var(--accent); transform: translateY(-2px); }
.docs-policy h3 { font-family: var(--font-serif); font-size: 18px; font-weight: 500; }
.docs-policy p { margin-top: 3px; font-size: 13.8px; color: var(--fg-3); }
.docs-policy > svg { margin-left: auto; color: var(--fg-3); flex-shrink: 0; }

@media (max-width: 960px) {
  .docs-hero-split { grid-template-columns: minmax(0, 1fr); gap: 22px; padding-bottom: 26px; }
  .docs-hero-art { order: -1; }
  .doc-hero-svg { max-width: 210px; }
  .guide-grid, .docs-policies { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 640px) {
  .docs-search kbd { display: none; }
  .docs-search input { padding-right: 16px; }
}

@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  *, *::before, *::after { transition: none !important; animation: none !important; }
  .doc-reveal { opacity: 1; transform: none; }
}

@media print {
  .topbar, .docs-toc, .docs-toc-m, .legal-tabs, .doc-pager, .page-foot { display: none !important; }
  .page.docs-page { max-width: none; padding: 0; }
  .docs-grid.legal { display: block; }
  .legal-sec { break-inside: avoid-page; }
}
`;
}
