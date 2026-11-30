import type { GoogleGenAI } from '@google/genai';
import { describe, expect, it } from 'vitest';
import {
  GeminiKeyPool,
  GeminiPoolExhaustedError,
  classifyPoolError,
} from '../../src/adapters/gemini/key-pool.js';
import { parseGeminiApiKeys } from '../../src/config/env.schema.js';

describe('GeminiKeyPool — 3-Tier Cooldown & 2D Failover', () => {
  it('parses & deduplicates GEMINI_API_KEYS + GEMINI_API_KEY and never leaks raw keys in health snapshot', () => {
    const keys = parseGeminiApiKeys({
      GEMINI_API_KEYS: 'AIzaSecretKey1111, AIzaSecretKey2222, AIzaSecretKey1111',
      GEMINI_API_KEY: 'AIzaSecretKey3333',
    });
    expect(keys).toEqual(['AIzaSecretKey1111', 'AIzaSecretKey2222', 'AIzaSecretKey3333']);

    const pool = new GeminiKeyPool({
      apiKeys: keys,
      clientFactory: () => ({}) as GoogleGenAI,
    });
    const snap = pool.getHealthSnapshot();
    expect(snap.totalKeys).toBe(3);
    expect(snap.healthyKeys).toBe(3);
    const json = JSON.stringify(snap);
    expect(json).not.toContain('AIzaSecretKey1111');
    expect(json).not.toContain('AIzaSecretKey2222');
    expect(json).toContain('key#1 (...1111)');
  });

  it('executes key-first 2D failover (all models on key 1 before key 2) with Tier 1 soft cooldown & Tier 2 escalation', async () => {
    let clock = 1_000_000;
    const pool = new GeminiKeyPool({
      apiKeys: ['key-aaaa', 'key-bbbb'],
      clientFactory: (k) => ({ tag: k }) as unknown as GoogleGenAI,
      now: () => clock,
      random: () => 0.5,
    });

    const attempts: string[] = [];
    const res = await pool.executeWithFailover(
      ['gemma-4-31b-it', 'gemma-4-26b-a4b-it'],
      async (client, model) => {
        const tag = (client as unknown as { tag: string }).tag;
        attempts.push(`${tag}:${model}`);
        if (tag === 'key-aaaa') {
          throw Object.assign(new Error('429 rate limit burst'), { status: 429 });
        }
        return 'ok';
      },
    );

    expect(res.value).toBe('ok');
    expect(res.modelUsed).toBe('gemma-4-31b-it');
    expect(attempts).toEqual([
      'key-aaaa:gemma-4-31b-it',
      'key-aaaa:gemma-4-26b-a4b-it',
      'key-bbbb:gemma-4-31b-it',
    ]);
    expect(pool.getHealthSnapshot().tier1CooldownKeys).toBe(1);

    clock += 20_000;
    const lease2 = pool.acquireForKey(0, 'gemma-4-31b-it')!;
    pool.reportFailure(lease2, Object.assign(new Error('429 burst #2'), { status: 429 }));
    clock += 35_000;
    const lease3 = pool.acquireForKey(0, 'gemma-4-31b-it')!;
    const escalated = pool.reportFailure(
      lease3,
      Object.assign(new Error('429 burst #3'), { status: 429 }),
    );
    expect(escalated.tier).toBe(2);
    expect(pool.getHealthSnapshot().tier2QuotaKeys).toBe(1);

    const otherModelLease = pool.acquireForKey(0, 'gemma-4-26b-a4b-it');
    expect(otherModelLease?.keyIndex).toBe(0);
  });

  it('quarantines Tier 3 auth/billing keys with Half-Open single-probe recovery and permanent disable on invalid key', async () => {
    let clock = 10_000_000;
    const pool = new GeminiKeyPool({
      apiKeys: ['key-bad1', 'key-bill'],
      clientFactory: (k) => ({ tag: k }) as unknown as GoogleGenAI,
      now: () => clock,
      random: () => 0.5,
      tier3QuarantineMs: 60_000,
    });

    const l0 = pool.acquire('gemini-4-hydrogen')!;
    const c0 = pool.reportFailure(
      l0,
      Object.assign(new Error('API_KEY_INVALID: bad key'), { status: 400 }),
    );
    expect(c0.tier).toBe(3);
    expect(c0.permanent).toBe(true);

    const l1 = pool.acquire('gemini-4-hydrogen')!;
    const c1 = pool.reportFailure(
      l1,
      Object.assign(new Error('PERMISSION_DENIED: BILLING_DISABLED'), { status: 403 }),
    );
    expect(c1.tier).toBe(3);
    expect(c1.permanent).toBe(false);

    await expect(
      pool.executeWithFailover(['gemini-4-hydrogen'], async () => 'never'),
    ).rejects.toBeInstanceOf(GeminiPoolExhaustedError);

    clock += 65_000;
    const probe1 = pool.acquire('gemini-4-hydrogen');
    expect(probe1?.isHalfOpenProbe).toBe(true);
    expect(probe1?.keyIndex).toBe(1);

    expect(pool.acquire('gemini-4-hydrogen')).toBeNull();

    pool.reportSuccess(probe1!);
    expect(pool.getHealthSnapshot().healthyKeys).toBe(1);
    expect(pool.getHealthSnapshot().permanentlyDisabledKeys).toBe(1);
    expect(classifyPoolError(Object.assign(new Error('Bad schema'), { status: 400 })).tier).toBe(0);
  });
});
