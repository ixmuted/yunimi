import type { MemoryContext, MemoryFact, MemoryScope } from '../ports/memory.port.js';
import type { HotFactEntry, HotUserIndex } from './memory.caches.js';
import { quantizeUnitVector } from './ranker.js';
import { canReadFact } from './scope.policy.js';

export type ScopeKey = 'global' | 'dm' | `guild:${string}`;

export function scopeKeyFor(scope: MemoryScope): ScopeKey {
  if (scope.kind === 'global') return 'global';
  if (scope.kind === 'dm') return 'dm';
  return `guild:${scope.guildId}`;
}

export function requiredScopeKeysForContext(ctx: MemoryContext): ScopeKey[] {
  if (ctx.kind === 'dm') return ['global', 'dm'];
  return ['global', `guild:${ctx.guildId}`];
}

export function toHotFactEntry(fact: MemoryFact): HotFactEntry {
  const embInt8 =
    fact.embQ && fact.embQ.byteLength > 0
      ? new Int8Array(fact.embQ.buffer, fact.embQ.byteOffset, fact.embQ.byteLength)
      : fact.emb?.v && fact.emb.v.length > 0
        ? quantizeUnitVector(fact.emb.v)
        : null;
  return {
    _id: fact._id,
    kind: fact.kind,
    text: fact.text,
    scope: fact.scope,
    importance: fact.importance,
    lastAccessedAt:
      fact.lastAccessedAt instanceof Date ? fact.lastAccessedAt : new Date(fact.lastAccessedAt),
    embInt8,
  };
}

/**
 * Applies an in-place add/update to a resident HotUserIndex without invalidating
 * or cold-reloading the user's entire cache on every save.
 */
export function upsertFactInHotIndex(
  index: HotUserIndex,
  fact: MemoryFact,
  maxFacts: number,
): HotUserIndex {
  const entry = toHotFactEntry(fact);
  const nextFacts = index.facts.filter((f) => f._id !== entry._id);
  nextFacts.push(entry);

  // Keep highest importance / most recently accessed facts within cap
  if (nextFacts.length > maxFacts) {
    nextFacts.sort(
      (a, b) =>
        b.importance - a.importance ||
        b.lastAccessedAt.getTime() - a.lastAccessedAt.getTime(),
    );
    nextFacts.length = maxFacts;
  }

  return {
    userId: index.userId,
    facts: nextFacts,
    loadedAt: index.loadedAt,
    complete: index.complete && nextFacts.length < maxFacts,
    centroidIndex: null, // Lazily rebuilt only if needed
  };
}

/** Removes a forgotten fact in-place without triggering a cold reload. */
export function removeFactFromHotIndex(
  index: HotUserIndex,
  factIds: ReadonlySet<string>,
): HotUserIndex {
  const nextFacts = index.facts.filter((f) => !factIds.has(f._id));
  if (nextFacts.length === index.facts.length) return index;
  return {
    userId: index.userId,
    facts: nextFacts,
    loadedAt: index.loadedAt,
    complete: index.complete,
    centroidIndex: null,
  };
}

/**
 * Deterministic, zero-LLM context digest:
 * Top <= 5 highest-importance facts visible in the active context, excluding any
 * already included in retrieved deltaFacts. Replaces unscoped profile card leaks.
 */
export function buildContextDigest(
  facts: readonly HotFactEntry[],
  ctx: MemoryContext,
  excludeIds: ReadonlySet<string>,
  maxItems = 5,
): Array<{ factId: string; kind: HotFactEntry['kind']; text: string; visibilityTag?: 'from a server' }> {
  const candidates: Array<{
    fact: HotFactEntry;
    tag?: 'from a server';
  }> = [];

  for (const f of facts) {
    if (excludeIds.has(f._id)) continue;
    const vis = canReadFact(f.scope, ctx);
    if (!vis.allowed) continue;
    candidates.push({ fact: f, tag: vis.tag });
  }

  candidates.sort(
    (a, b) =>
      b.fact.importance - a.fact.importance ||
      b.fact.lastAccessedAt.getTime() - a.fact.lastAccessedAt.getTime(),
  );

  return candidates.slice(0, maxItems).map((c) => ({
    factId: c.fact._id,
    kind: c.fact.kind,
    text: c.fact.text,
    visibilityTag: c.tag,
  }));
}

/**
 * Enforces deterministic scope clamping on auto-extracted facts so an LLM
 * can NEVER assign a cross-guild scope or leak a DM fact into global scope.
 */
export function clampExtractedScope(
  rawScope: MemoryScope | undefined,
  sourceGuildId: string | undefined,
): MemoryScope {
  if (!sourceGuildId) {
    // DM turns always stay DM-scoped for auto-extracted facts
    return { kind: 'dm' };
  }
  if (rawScope?.kind === 'global') {
    return { kind: 'global' };
  }
  return { kind: 'guild', guildId: sourceGuildId };
}

const TRIVIAL_MSG_RE =
  /^(?:ok(?:ay)?|k|kk|lol+|lmao+|lmfao+|haha+|hehe+|yo+|hi+|hey+|sup|bruh|bro|fr|bet|nice|cool|yep|yup|nope|nah|yes|no|ty|thx|thanks|np|gn|gm|wdym|idk|idc|same|real|true|facts|w|l|rip|oof|gg|ez|wtf|omg|\p{Emoji_Presentation}+|\s)+$/iu;

/**
 * Cheap local pre-check (< 0.05ms): returns true for trivial one-word/emoji chatter
 * that should skip query embedding entirely even before triage completes.
 */
export function isTrivialQueryText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 4) return true;
  if (trimmed.length <= 24 && TRIVIAL_MSG_RE.test(trimmed)) return true;
  return false;
}
