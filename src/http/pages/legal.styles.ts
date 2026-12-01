/**
 * Krix-inspired warm editorial design system for Yunimi's backend-hosted
 * Privacy Policy and Terms of Service pages.
 * Zero external fonts, zero external stylesheets, full light/dark support.
 */
export function getLegalCss(): string {
  return `
:root {
  --font-sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --font-serif: ui-serif, "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, Cambria, "Times New Roman", serif;
  --font-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;

  --bg: #faf9f5;
  --bg-surface-0: #ffffff;
  --bg-surface-1: #faf9f5;
  --bg-surface-2: #f0eee6;
  --fg: #141413;
  --fg-2: #3d3d3a;
  --fg-3: #6b6a64;
  --hover: rgba(31, 30, 29, 0.05);
  --border-subtle: rgba(31, 30, 29, 0.1);
  --border-medium: rgba(31, 30, 29, 0.18);

  --accent: #c6613f;
  --accent-hover: #b4553a;
  --accent-soft: rgba(198, 97, 63, 0.12);

  --t-clay: #b4553a; --t-clay-bg: rgba(198, 97, 63, 0.13);
  --t-olive: #5b6f43; --t-olive-bg: rgba(120, 140, 93, 0.18);
  --t-kraft: #8f6234; --t-kraft-bg: rgba(212, 162, 127, 0.24);
  --t-fig: #7a4768; --t-fig-bg: rgba(150, 90, 130, 0.14);
  --t-cactus: #2f7260; --t-cactus-bg: rgba(61, 122, 106, 0.15);
  --t-slate: #4f4e49; --t-slate-bg: rgba(85, 84, 79, 0.12);

  --shadow-sm: 0 1px 2px rgba(20, 20, 19, 0.04), 0 1px 3px rgba(20, 20, 19, 0.04);
  --shadow-md: 0 4px 20px rgba(20, 20, 19, 0.05), 0 1px 3px rgba(20, 20, 19, 0.04);
  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 16px;
  --radius-xl: 20px;
  --radius-full: 9999px;
  color-scheme: light;
}

html.dark {
  --bg: #262624;
  --bg-surface-0: #30302e;
  --bg-surface-1: #2b2b29;
  --bg-surface-2: #3a3938;
  --fg: #faf9f5;
  --fg-2: #dedcd1;
  --fg-3: #9c9a92;
  --hover: rgba(250, 249, 245, 0.06);
  --border-subtle: rgba(222, 220, 209, 0.11);
  --border-medium: rgba(222, 220, 209, 0.2);

  --accent: #d97757;
  --accent-hover: #e58a6b;
  --accent-soft: rgba(217, 119, 87, 0.16);

  --t-clay: #e8957a; --t-clay-bg: rgba(217, 119, 87, 0.18);
  --t-olive: #a9bf8b; --t-olive-bg: rgba(120, 140, 93, 0.24);
  --t-kraft: #e6bc98; --t-kraft-bg: rgba(212, 162, 127, 0.2);
  --t-fig: #cfa3c1; --t-fig-bg: rgba(150, 90, 130, 0.26);
  --t-cactus: #82c9b5; --t-cactus-bg: rgba(61, 122, 106, 0.28);
  --t-slate: #c9c7bd; --t-slate-bg: rgba(222, 220, 209, 0.12);

  --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.28), 0 1px 3px rgba(0, 0, 0, 0.2);
  --shadow-md: 0 4px 20px rgba(0, 0, 0, 0.3), 0 1px 3px rgba(0, 0, 0, 0.22);
  color-scheme: dark;
}

[data-tint="clay"] { --t: var(--t-clay); --tb: var(--t-clay-bg); }
[data-tint="olive"] { --t: var(--t-olive); --tb: var(--t-olive-bg); }
[data-tint="kraft"] { --t: var(--t-kraft); --tb: var(--t-kraft-bg); }
[data-tint="fig"] { --t: var(--t-fig); --tb: var(--t-fig-bg); }
[data-tint="cactus"] { --t: var(--t-cactus); --tb: var(--t-cactus-bg); }
[data-tint="slate"] { --t: var(--t-slate); --tb: var(--t-slate-bg); }

*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
html {
  font-family: var(--font-sans);
  font-size: 15px;
  line-height: 1.55;
  background: var(--bg);
  color: var(--fg);
  -webkit-font-smoothing: antialiased;
  scroll-behavior: smooth;
  overflow-x: clip;
}
body { min-height: 100vh; min-height: 100dvh; background: var(--bg); color: var(--fg); }
a { color: inherit; text-decoration: none; }
button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; }
code { font-family: var(--font-mono); }
::selection { background: var(--accent-soft); }
:focus:not(:focus-visible) { outline: none; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }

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
  z-index: 200;
}
.skip-link:focus { left: 16px; }

/* Top bar */
.topbar {
  position: sticky;
  top: 0;
  z-index: 100;
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  background: color-mix(in srgb, var(--bg) 86%, transparent);
  border-bottom: 1px solid var(--border-subtle);
}
.topbar-inner {
  max-width: 1120px;
  margin: 0 auto;
  height: 56px;
  padding: 0 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-family: var(--font-serif);
  font-size: 20px;
  font-weight: 500;
  letter-spacing: -0.015em;
}
.brand-mark {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: #141413;
  color: #d97757;
  font-family: var(--font-serif);
  font-size: 16px;
  font-weight: 600;
  border: 1px solid rgba(250, 249, 245, 0.14);
}
.topbar-actions { display: flex; align-items: center; gap: 8px; }
.theme-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 36px;
  min-width: 36px;
  padding: 0 11px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface-0);
  color: var(--fg-2);
  font-size: 13px;
  font-weight: 500;
  transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.theme-btn:hover { background: var(--hover); border-color: var(--border-medium); color: var(--fg); }

/* Page shell */
.page {
  max-width: 1120px;
  margin: 0 auto;
  padding: 36px 24px 80px;
}

/* Header */
.docs-head {
  display: flex;
  gap: 20px;
  align-items: flex-start;
  padding-bottom: 30px;
  border-bottom: 1px solid var(--border-subtle);
}
.docs-badge {
  width: 46px;
  height: 46px;
  border-radius: 13px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--tb, var(--bg-surface-2));
  color: var(--t, var(--accent));
  flex-shrink: 0;
}
.docs-head-body { flex: 1; min-width: 0; }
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
  font-size: 16.5px;
  line-height: 1.62;
  color: var(--fg-2);
}
.docs-head-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 14px;
  margin-top: 16px;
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
}

/* Pill tabs */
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
  height: 36px;
  padding: 0 14px;
  border-radius: 9px;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--fg-2);
  white-space: nowrap;
  transition: background-color 0.14s ease, color 0.14s ease;
}
.legal-tabs a:hover { color: var(--fg); background: var(--hover); }
.legal-tabs a[aria-current="page"] {
  background: var(--bg-surface-0);
  color: var(--fg);
  box-shadow: var(--shadow-sm);
}

/* Plain English 4-card strip */
.legal-facts-title {
  margin-top: 30px;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--fg-3);
}
.legal-facts {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  margin-top: 12px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-xl);
  background: var(--bg-surface-0);
  box-shadow: var(--shadow-sm);
  overflow: hidden;
}
.legal-fact {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 22px;
  border-left: 1px solid var(--border-subtle);
}
.legal-fact:first-child { border-left: 0; }
.tile {
  width: 38px;
  height: 38px;
  border-radius: 11px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--t, var(--fg));
  background: var(--tb, var(--bg-surface-2));
}
.legal-fact h3 {
  font-family: var(--font-serif);
  font-size: 17.5px;
  font-weight: 500;
  line-height: 1.25;
}
.legal-fact p {
  font-size: 13.8px;
  line-height: 1.58;
  color: var(--fg-3);
}

/* 2-column grid (sticky TOC + numbered sections) */
.docs-grid {
  display: grid;
  grid-template-columns: 230px minmax(0, 1fr);
  gap: 52px;
  align-items: start;
  margin-top: 36px;
}
.docs-toc {
  position: sticky;
  top: 76px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-right: 12px;
}
.docs-toc-label {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--fg-3);
  margin-bottom: 8px;
  padding-left: 10px;
}
.docs-toc a {
  display: block;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  font-size: 13.5px;
  line-height: 1.4;
  color: var(--fg-3);
  transition: background-color 0.14s ease, color 0.14s ease;
}
.docs-toc a:hover { background: var(--hover); color: var(--fg); }

/* Mobile TOC */
.docs-toc-m {
  display: none;
  margin-bottom: 24px;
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
.docs-toc-bullets {
  list-style: none;
  padding: 0 16px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 14px;
  color: var(--fg-2);
}
.docs-toc-bullets a:hover { color: var(--accent); }

/* Legal article sections */
.legal-body { display: flex; flex-direction: column; min-width: 0; }
.legal-sec {
  scroll-margin-top: 78px;
  display: grid;
  grid-template-columns: 52px minmax(0, 1fr);
  gap: 0 8px;
  padding: 34px 0;
  border-top: 1px solid var(--border-subtle);
}
.legal-sec:first-of-type { border-top: 0; padding-top: 0; }
.legal-num {
  font-family: var(--font-serif);
  font-size: 28px;
  line-height: 1.1;
  color: var(--accent);
}
.legal-text { min-width: 0; }
.legal-sec h2 {
  font-family: var(--font-serif);
  font-weight: 400;
  font-size: clamp(22px, 2.5vw, 27px);
  line-height: 1.22;
  letter-spacing: -0.015em;
  margin-bottom: 14px;
}
.legal-text p, .legal-text li {
  font-size: 15.2px;
  line-height: 1.72;
  color: var(--fg-2);
  max-width: 68ch;
}
.legal-text p + p { margin-top: 12px; }
.legal-text ul {
  margin: 14px 0 0 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.legal-text li::marker { color: var(--accent); }
.legal-text strong { color: var(--fg); font-weight: 600; }
.legal-text a {
  color: var(--fg);
  text-decoration: underline;
  text-decoration-color: var(--accent);
  text-decoration-thickness: 1px;
  text-underline-offset: 3px;
}
.legal-text a:hover { color: var(--accent); }
.inline-code {
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--bg-surface-2);
  border: 1px solid var(--border-subtle);
  font-size: 0.86em;
  color: var(--fg);
  overflow-wrap: anywhere;
}
.legal-caps {
  font-size: 13.5px !important;
  letter-spacing: 0.01em;
  color: var(--fg-3) !important;
}

/* Tables */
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
  font-size: 12.5px;
  font-weight: 600;
  color: var(--fg-3);
  background: var(--bg-surface-1);
  border-bottom: 1px solid var(--border-subtle);
  white-space: nowrap;
}
.doc-table td {
  padding: 13px 16px;
  vertical-align: top;
  line-height: 1.62;
  color: var(--fg-2);
  border-bottom: 1px solid var(--border-subtle);
}
.doc-table tbody tr:last-child td { border-bottom: 0; }
.doc-table td:first-child { color: var(--fg); }

/* Contact callout & pager */
.legal-contact {
  margin-top: 32px;
  padding: 20px 22px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface-0);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
}
.legal-contact strong { display: block; font-size: 15px; color: var(--fg); }
.legal-contact .d { display: block; margin-top: 3px; font-size: 13.8px; color: var(--fg-3); }
.btn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 38px;
  padding: 0 14px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-medium);
  background: var(--bg-surface-1);
  color: var(--fg);
  font-size: 13.5px;
  font-weight: 500;
  transition: background-color 0.14s ease, border-color 0.14s ease;
}
.btn:hover { background: var(--hover); border-color: var(--accent); }

.doc-pager {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  margin-top: 24px;
}
.doc-pager-card {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 18px 20px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
  background: var(--bg-surface-0);
  transition: border-color 0.16s ease, transform 0.18s ease;
}
.doc-pager-card:hover { border-color: var(--accent); transform: translateY(-2px); }
.doc-pager-next { text-align: right; align-items: flex-end; }
.doc-pager-dir { display: inline-flex; align-items: center; gap: 4px; font-size: 12.5px; color: var(--fg-3); }
.doc-pager-title { font-family: var(--font-serif); font-size: 18px; color: var(--fg); }

.site-foot {
  max-width: 1120px;
  margin: 0 auto;
  padding: 20px 24px 40px;
  border-top: 1px solid var(--border-subtle);
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 12px;
  font-size: 13px;
  color: var(--fg-3);
}
.site-foot a:hover { color: var(--fg); }

@media (max-width: 960px) {
  .legal-facts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .legal-fact:nth-child(3) { border-left: 0; border-top: 1px solid var(--border-subtle); }
  .legal-fact:nth-child(4) { border-top: 1px solid var(--border-subtle); }
  .docs-grid { grid-template-columns: 1fr; gap: 24px; }
  .docs-toc { display: none; }
  .docs-toc-m { display: block; }
}

@media (max-width: 600px) {
  .page { padding: 24px 16px 64px; }
  .topbar-inner { padding: 0 16px; }
  .docs-head { flex-direction: column; gap: 14px; }
  .legal-facts { grid-template-columns: 1fr; }
  .legal-fact { border-left: 0; border-top: 1px solid var(--border-subtle); }
  .legal-fact:first-child { border-top: 0; }
  .legal-sec { grid-template-columns: 1fr; gap: 6px; padding: 26px 0; }
  .doc-pager { grid-template-columns: 1fr; }
  .doc-pager-next { text-align: left; align-items: flex-start; }
  .legal-tabs a, .theme-btn, .btn { min-height: 44px; }
}

@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  *, *::before, *::after { transition: none !important; animation: none !important; }
}
`;
}
