import type {
  GuildSocialEdge,
  MemoryContext,
  MemoryScope,
  SocialEdgeCandidate,
  SocialRelationType,
  VectorScopeFilter,
} from '../ports/memory.port.js';

export type NeverStoreCategory =
  | 'government_id'
  | 'financial_account'
  | 'credential_secret'
  | 'immigration_status'
  | 'criminal_history'
  | 'exact_home_address';

export interface NeverStoreCheck {
  readonly blocked: boolean;
  readonly category?: NeverStoreCategory;
}

export interface FactVisibility {
  readonly allowed: boolean;
  readonly tag?: 'from a server';
}

export interface RelationshipVisibility {
  readonly allowed: true;
  readonly mode: 'full' | 'tone_only';
}

export interface CanonicalPair {
  readonly id: string;
  readonly users: readonly [string, string];
}

export interface SanitizedSocialUpdate {
  readonly allowed: boolean;
  readonly relationType: SocialRelationType;
  readonly status: 'active' | 'cooled_down';
  readonly sentiment: number;
  readonly summary: string;
  readonly deescalate: boolean;
  readonly blockedReason?: string;
}

const NEVER_STORE_PATTERNS: ReadonlyArray<{
  readonly category: NeverStoreCategory;
  readonly pattern: RegExp;
}> = [
  {
    category: 'government_id',
    pattern:
      /\b(?:\d{3}-\d{2}-\d{4}|ssn|social security|passport\s*(?:no|number|#)?\s*[:=]?\s*[a-z0-9]{6,}|aadhaar\s*(?:no|number)?\s*[:=]?\s*\d{4}[\s-]?\d{4}[\s-]?\d{4}|driver'?s?\s+licen[cs]e\s*(?:no|number)?)\b/i,
  },
  {
    category: 'financial_account',
    pattern:
      /\b(?:cvv\s*[:=]?\s*\d{3,4}|routing\s+number|iban\s*[:=]?\s*[a-z]{2}\d{2}|bank\s+account\s*(?:no|number))\b/i,
  },
  {
    category: 'credential_secret',
    pattern:
      /\b(?:ghp_[a-zA-Z0-9]{20,}|sk-[a-zA-Z0-9]{20,}|AIza[0-9A-Za-z\-_]{30,}|password\s*(?:is|:|=)\s*\S+|api[_-]?key\s*(?:is|:|=)\s*\S+|secret[_-]?token\s*(?:is|:|=)\s*\S+)\b/i,
  },
  {
    category: 'immigration_status',
    pattern: /\b(?:undocumented|illegal\s+immigrant|visa\s+overstay|green\s+card\s+number|asylum\s+case)\b/i,
  },
  {
    category: 'criminal_history',
    pattern: /\b(?:convicted\s+of|arrest\s+record|felony\s+record|probation\s+officer|criminal\s+record)\b/i,
  },
  {
    category: 'exact_home_address',
    pattern:
      /\b(?:lives?\s+at\s+\d{1,5}\s+[a-z0-9.\s]+(?:st|street|ave|avenue|rd|road|blvd|lane|ln|dr|drive|apt|flat)\b|home\s+address\s*(?:is|:)\s*\d+)/i,
  },
];

const PRIVATE_LEAK_PATTERNS =
  /\b(?:in\s+dms?|private\s+message|dm'?d\s+me|home\s+address|phone\s+number|real\s+name\s+is|doxx|doxing)\b/i;

const HARASSMENT_OR_PILEON_PATTERNS =
  /\b(?:doxx|swat|kill\s+yourself|kys|raid\s+their|harass\s+them|pile\s+on)\b/i;

export function canonicalPairId(
  guildId: string,
  userA: string,
  userB: string,
): CanonicalPair {
  const sorted: readonly [string, string] =
    userA <= userB ? [userA, userB] : [userB, userA];
  return {
    id: `${guildId}:${sorted[0]}:${sorted[1]}`,
    users: sorted,
  };
}

export function canReadFact(
  scope: MemoryScope,
  ctx: MemoryContext,
): FactVisibility {
  if (scope.kind === 'global') {
    return { allowed: true };
  }
  if (scope.kind === 'dm') {
    return ctx.kind === 'dm' ? { allowed: true } : { allowed: false };
  }
  if (ctx.kind === 'dm') {
    return { allowed: true, tag: 'from a server' };
  }
  return ctx.guildId === scope.guildId ? { allowed: true } : { allowed: false };
}

export function buildVectorScopeFilter(
  ctx: MemoryContext,
  includeArchived = false,
): VectorScopeFilter {
  const status = includeArchived ? (['active', 'archived'] as const) : 'active';
  if (ctx.kind === 'dm') {
    return {
      userId: ctx.userId,
      status,
      allowedScopeKinds: ['global', 'dm', 'guild'],
    };
  }
  return {
    userId: ctx.userId,
    status,
    allowedScopeKinds: ['global', 'guild'],
    guildId: ctx.guildId,
  };
}

export function canReadRelationship(ctx: MemoryContext): RelationshipVisibility {
  return {
    allowed: true,
    mode: ctx.kind === 'dm' ? 'full' : 'tone_only',
  };
}

export function canReadGuildLayer(
  targetGuildId: string,
  ctx: MemoryContext,
): boolean {
  return ctx.kind === 'guild' && ctx.guildId === targetGuildId;
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (shouldDouble) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function hasLuhnCreditCard(text: string): boolean {
  const candidates = text.match(/(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g);
  if (!candidates) return false;
  for (const raw of candidates) {
    const hasSeparator = /[ -]/.test(raw);
    const digits = raw.replace(/[ -]/g, '');
    if (digits.length < 13 || digits.length > 19) continue;
    // Contiguous 17-19 digit numbers are commonly Discord snowflakes unless formatted like a card
    if (!hasSeparator && digits.length >= 17) continue;
    if (passesLuhn(digits)) return true;
  }
  return false;
}

export function checkNeverStore(text: string): NeverStoreCheck {
  for (const rule of NEVER_STORE_PATTERNS) {
    if (rule.pattern.test(text)) {
      return { blocked: true, category: rule.category };
    }
  }
  if (hasLuhnCreditCard(text)) {
    return { blocked: true, category: 'financial_account' };
  }
  return { blocked: false };
}

export function canWriteGuildLayer(
  sourceCtx: MemoryContext,
  targetGuildId: string,
  text: string,
): { readonly allowed: boolean; readonly reason?: string } {
  if (sourceCtx.kind !== 'guild' || sourceCtx.guildId !== targetGuildId) {
    return { allowed: false, reason: 'Public guild memory only accepts same-server turns.' };
  }
  const neverStore = checkNeverStore(text);
  if (neverStore.blocked) {
    return { allowed: false, reason: `Blocked sensitive category: ${neverStore.category}` };
  }
  if (PRIVATE_LEAK_PATTERNS.test(text)) {
    return { allowed: false, reason: 'Blocked private or DM-derived content from server memory.' };
  }
  return { allowed: true };
}

export function sanitizeFightTransition(
  existing: GuildSocialEdge | null,
  candidate: SocialEdgeCandidate,
): SanitizedSocialUpdate {
  if (
    HARASSMENT_OR_PILEON_PATTERNS.test(candidate.summary) ||
    HARASSMENT_OR_PILEON_PATTERNS.test(candidate.event.note)
  ) {
    return {
      allowed: false,
      relationType: existing?.relationType ?? 'neutral',
      status: 'cooled_down',
      sentiment: 0,
      summary: existing?.summary ?? '',
      deescalate: true,
      blockedReason: 'Blocked harassment or pile-on content.',
    };
  }

  const neverStore = checkNeverStore(`${candidate.summary} ${candidate.event.note}`);
  if (neverStore.blocked) {
    return {
      allowed: false,
      relationType: existing?.relationType ?? 'neutral',
      status: 'cooled_down',
      sentiment: 0,
      summary: existing?.summary ?? '',
      deescalate: true,
      blockedReason: `Blocked sensitive category: ${neverStore.category}`,
    };
  }

  let relationType: SocialRelationType = candidate.relationType;
  let status: 'active' | 'cooled_down' = 'active';
  let sentiment = Math.max(-1, Math.min(1, candidate.sentiment));

  if (
    existing &&
    (existing.relationType === 'active_beef' || existing.relationType === 'rivals') &&
    (candidate.event.kind === 'makeup' ||
      candidate.relationType === 'resolved_conflict' ||
      (candidate.event.kind === 'banter' && sentiment >= 0.25))
  ) {
    relationType = 'resolved_conflict';
    status = 'cooled_down';
    sentiment = Math.max(0, sentiment);
  }

  const deescalate = relationType === 'active_beef';

  return {
    allowed: true,
    relationType,
    status,
    sentiment,
    summary: candidate.summary.slice(0, 160),
    deescalate,
  };
}
