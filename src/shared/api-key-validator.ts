import type { ApiKeyProvider } from './api-key-crypto.js';

export interface ApiKeyValidationResult {
  readonly ok: boolean;
  readonly error?: string;
}

const GROQ_KEY_RE = /^gsk_[A-Za-z0-9_-]{20,200}$/;
const GEMINI_KEY_RE = /^AIza[A-Za-z0-9_-]{25,120}$/;

const GROQ_VERIFY_URL = 'https://api.groq.com/openai/v1/models';
const GEMINI_VERIFY_URL = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1';
const VERIFY_TIMEOUT_MS = 5_000;

export function validateApiKeyFormat(
  provider: ApiKeyProvider,
  rawKey: string,
): ApiKeyValidationResult {
  const key = rawKey.trim();
  if (!key) return { ok: true };
  if (/\s/.test(key)) {
    return {
      ok: false,
      error: `Your ${provider === 'groq' ? 'Groq' : 'Gemini'} API key cannot contain spaces or line breaks.`,
    };
  }

  if (provider === 'groq' && !GROQ_KEY_RE.test(key)) {
    return {
      ok: false,
      error:
        'Invalid Groq API key format. A real Groq key starts with `gsk_` (get one at console.groq.com).',
    };
  }

  if (provider === 'gemini' && !GEMINI_KEY_RE.test(key)) {
    return {
      ok: false,
      error:
        'Invalid Gemini API key format. A real Gemini key starts with `AIza` (get one at aistudio.google.com).',
    };
  }

  return { ok: true };
}

/**
 * Verifies that a user-supplied Groq or Gemini API key is both syntactically valid
 * and accepted by the provider's live API before saving it.
 */
export async function verifyCustomApiKey(
  provider: ApiKeyProvider,
  rawKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ApiKeyValidationResult> {
  const key = rawKey.trim();
  if (!key) return { ok: true };

  const formatCheck = validateApiKeyFormat(provider, key);
  if (!formatCheck.ok) return formatCheck;

  const signal = AbortSignal.timeout(VERIFY_TIMEOUT_MS);
  try {
    const res =
      provider === 'groq'
        ? await fetchImpl(GROQ_VERIFY_URL, {
            method: 'GET',
            headers: { Authorization: `Bearer ${key}` },
            signal,
          })
        : await fetchImpl(GEMINI_VERIFY_URL, {
            method: 'GET',
            headers: { 'x-goog-api-key': key },
            signal,
          });

    if (res.ok) {
      return { ok: true };
    }

    if (res.status === 400 || res.status === 401 || res.status === 403) {
      return {
        ok: false,
        error:
          provider === 'groq'
            ? 'That Groq API key was rejected (invalid or revoked). Double-check it at console.groq.com.'
            : 'That Gemini API key was rejected (invalid or missing Gemini API access). Double-check it at aistudio.google.com.',
      };
    }

    if (res.status === 429) {
      // Rate-limited still proves the key authenticated successfully
      return { ok: true };
    }

    return {
      ok: false,
      error: `Could not verify your ${provider === 'groq' ? 'Groq' : 'Gemini'} key right now (provider returned HTTP ${res.status}). Try again in a moment.`,
    };
  } catch {
    return {
      ok: false,
      error: `Timed out while verifying your ${provider === 'groq' ? 'Groq' : 'Gemini'} API key. Try again in a moment.`,
    };
  }
}
