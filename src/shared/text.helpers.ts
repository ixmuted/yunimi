export function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 1)}…`;
}

export function sanitizeUserText(text: string): string {
  return text.replace(/\u0000/g, '').trim();
}

export function escapeMarkdown(text: string): string {
  return text.replace(/([\\*_~`|>])/g, '\\$1');
}

/**
 * Splits text into Discord-safe chunks (<= maxLen) while preserving code fences
 * and preferring paragraph/line/word boundaries.
 */
export function chunkDiscordText(text: string, maxLen = 2000): string[] {
  const cleaned = text.trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxLen) return [cleaned];

  const chunks: string[] = [];
  let remaining = cleaned;
  let openFenceLang: string | null = null;

  while (remaining.length > 0) {
    const prefix: string = openFenceLang !== null ? `\`\`\`${openFenceLang}\n` : '';
    const reserveForClose = 4;
    const budget = Math.max(100, maxLen - prefix.length - reserveForClose);

    if (remaining.length <= budget) {
      chunks.push(`${prefix}${remaining}`);
      break;
    }

    const slice = remaining.slice(0, budget);
    let splitIdx = slice.lastIndexOf('\n\n');
    if (splitIdx < budget * 0.4) {
      splitIdx = slice.lastIndexOf('\n');
    }
    if (splitIdx < budget * 0.4) {
      splitIdx = slice.lastIndexOf(' ');
    }
    if (splitIdx <= 0) {
      splitIdx = budget;
    }

    const part = remaining.slice(0, splitIdx).trimEnd();
    remaining = remaining.slice(splitIdx).trimStart();

    let chunk: string = `${prefix}${part}`;

    const fenceMatches: RegExpMatchArray | null = chunk.match(/```([a-zA-Z0-9_-]*)/g);
    const fenceCount = fenceMatches ? fenceMatches.length : 0;
    if (fenceCount % 2 === 1 && fenceMatches) {
      const lastFence: string = fenceMatches[fenceCount - 1] ?? '```';
      openFenceLang = lastFence.slice(3);
      chunk = `${chunk}\n\`\`\``;
    } else {
      openFenceLang = null;
    }

    chunks.push(chunk);
  }

  return chunks;
}
