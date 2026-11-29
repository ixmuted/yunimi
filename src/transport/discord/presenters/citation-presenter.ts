import type { LlmCitation } from '../../../core/ports/llm.port.js';

export function formatCitationsBlock(citations: readonly LlmCitation[] | undefined): string {
  if (!citations || citations.length === 0) return '';

  const unique: LlmCitation[] = [];
  const seen = new Set<string>();
  for (const c of citations) {
    if (!c.url || seen.has(c.url)) continue;
    seen.add(c.url);
    unique.push(c);
    if (unique.length >= 6) break;
  }

  if (unique.length === 0) return '';

  const links = unique.map((c, idx) => {
    const label = c.title?.trim() || `Source ${idx + 1}`;
    // Angle brackets suppress Discord auto-embed spam while keeping clickable links
    return `[${label}](<${c.url}>)`;
  });

  return `\n\n-# Sources: ${links.join(' • ')}`;
}
