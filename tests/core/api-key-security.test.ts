import { describe, expect, it, vi } from 'vitest';
import { ApiKeyCryptoService } from '../../src/shared/api-key-crypto.js';
import { validateApiKeyFormat, verifyCustomApiKey } from '../../src/shared/api-key-validator.js';

describe('API Key RSA-2048 Encryption & Live Verification', () => {
  it('encrypts with RSA-2048 OAEP-SHA256 + AES-256-GCM + SHA-256 and enforces user/provider AAD binding', () => {
    const cryptoSvc = ApiKeyCryptoService.fromPrivateKeyPem();
    const secret = 'gsk_1234567890abcdefghijklmnop';

    const encrypted = cryptoSvc.encrypt(secret, { userId: 'u1', provider: 'groq' });
    expect(ApiKeyCryptoService.isEncryptedPayload(encrypted)).toBe(true);
    expect(encrypted).not.toContain(secret);
    expect(cryptoSvc.hashKey(secret)).toMatch(/^[a-f0-9]{64}$/);

    // Valid decrypt
    expect(cryptoSvc.decrypt(encrypted, { userId: 'u1', provider: 'groq' })).toBe(secret);

    // Wrong user or wrong provider MUST fail AAD check
    expect(cryptoSvc.decrypt(encrypted, { userId: 'u2', provider: 'groq' })).toBeNull();
    expect(cryptoSvc.decrypt(encrypted, { userId: 'u1', provider: 'gemini' })).toBeNull();

    // Tampered SHA-256 hash MUST fail integrity check
    const tampered = `${encrypted.slice(0, -1)}${encrypted.endsWith('0') ? '1' : '0'}`;
    expect(cryptoSvc.decrypt(tampered, { userId: 'u1', provider: 'groq' })).toBeNull();
  });

  it('rejects random/malformed keys with clear custom error messages', () => {
    expect(validateApiKeyFormat('groq', 'not-a-real-key').ok).toBe(false);
    expect(validateApiKeyFormat('groq', 'not-a-real-key').error).toContain('gsk_');
    expect(validateApiKeyFormat('gemini', 'hello world').ok).toBe(false);
    expect(validateApiKeyFormat('gemini', 'random_garbage_1234567890').error).toContain('AIza');
    expect(validateApiKeyFormat('groq', '').ok).toBe(true);
  });

  it('verifies real keys against provider endpoints and rejects invalid/revoked keys with custom errors', async () => {
    const validGroq = 'gsk_abcdefghijklmnopqrstuvwxyz123456';
    const validGemini = 'AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz123456';

    const okFetch = vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
    const rejectFetch = vi.fn(async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch;

    expect((await verifyCustomApiKey('groq', validGroq, okFetch)).ok).toBe(true);
    expect((await verifyCustomApiKey('gemini', validGemini, okFetch)).ok).toBe(true);

    const badGroq = await verifyCustomApiKey('groq', validGroq, rejectFetch);
    expect(badGroq.ok).toBe(false);
    expect(badGroq.error).toContain('rejected');

    const badGemini = await verifyCustomApiKey('gemini', validGemini, rejectFetch);
    expect(badGemini.ok).toBe(false);
    expect(badGemini.error).toContain('rejected');
  });
});
