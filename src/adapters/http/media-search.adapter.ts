import { LIMITS } from '../../config/limits.config.js';
import type {
  GifMediaResult,
  IMediaSearchPort,
  MediaSearchResult,
  MemeMediaResult,
} from '../../core/ports/media-search.port.js';

interface ProviderCircuit {
  failures: number;
  openUntil: number;
}

const MAX_JSON_BYTES = 512 * 1024;
const CIRCUIT_OPEN_MS = 60_000;
const CIRCUIT_FAIL_THRESHOLD = 3;
const SAFE_SUBREDDIT_RE = /^[a-zA-Z0-9_]{2,24}$/;

/**
 * External media search adapter (GIPHY + meme-api.com):
 * - Zero base64 heap buffering: returns clean URLs only.
 * - Strict 4s AbortSignal.timeout + per-provider circuit breaker.
 * - Strict SFW gating (`rating=pg-13` on GIPHY; `!nsfw && !spoiler` on memes).
 */
export class MediaSearchAdapter implements IMediaSearchPort {
  private readonly giphyCircuit: ProviderCircuit = { failures: 0, openUntil: 0 };
  private readonly memeCircuit: ProviderCircuit = { failures: 0, openUntil: 0 };

  constructor(
    private readonly giphyApiKey?: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  isGiphyConfigured(): boolean {
    return Boolean(this.giphyApiKey && this.giphyApiKey.trim().length > 0);
  }

  async searchGif(
    query: string,
    signal?: AbortSignal,
  ): Promise<MediaSearchResult<GifMediaResult>> {
    return this.searchGiphyEndpoint('gifs', query, signal);
  }

  async searchSticker(
    query: string,
    signal?: AbortSignal,
  ): Promise<MediaSearchResult<GifMediaResult>> {
    return this.searchGiphyEndpoint('stickers', query, signal);
  }

  async fetchMeme(
    subreddit?: string,
    signal?: AbortSignal,
  ): Promise<MediaSearchResult<MemeMediaResult>> {
    if (Date.now() < this.memeCircuit.openUntil) {
      return { ok: false, error: 'Meme service is temporarily cooling down.' };
    }

    const cleanSub = subreddit?.trim().replace(/^r\//i, '') ?? '';
    const subSegment = cleanSub && SAFE_SUBREDDIT_RE.test(cleanSub) ? `/${cleanSub}` : '';
    const url = `https://meme-api.com/gimme${subSegment}/5`;

    try {
      const data = (await this.fetchJson(url, signal)) as {
        memes?: Array<Record<string, unknown>>;
        url?: string;
        title?: string;
        subreddit?: string;
        postLink?: string;
        nsfw?: boolean;
        spoiler?: boolean;
      };

      const candidates = Array.isArray(data.memes) ? data.memes : [data];
      const safe = candidates.find(
        (m) =>
          m &&
          m['nsfw'] === false &&
          m['spoiler'] === false &&
          typeof m['url'] === 'string' &&
          /^https?:\/\//i.test(String(m['url'])),
      );

      if (!safe) {
        return { ok: false, error: 'No SFW meme found right now.' };
      }

      this.recordSuccess(this.memeCircuit);
      return {
        ok: true,
        data: {
          url: String(safe['url']),
          title: String(safe['title'] ?? 'Meme').slice(0, 200),
          subreddit: String(safe['subreddit'] ?? (cleanSub || 'memes')),
          postLink: String(safe['postLink'] ?? ''),
        },
      };
    } catch {
      this.recordFailure(this.memeCircuit);
      return { ok: false, error: 'Could not reach meme provider.' };
    }
  }

  private async searchGiphyEndpoint(
    kind: 'gifs' | 'stickers',
    query: string,
    signal?: AbortSignal,
  ): Promise<MediaSearchResult<GifMediaResult>> {
    if (!this.isGiphyConfigured()) {
      return { ok: false, error: 'GIPHY_API_KEY is not configured.' };
    }
    if (Date.now() < this.giphyCircuit.openUntil) {
      return { ok: false, error: 'GIPHY service is temporarily cooling down.' };
    }

    const params = new URLSearchParams({
      api_key: this.giphyApiKey!,
      q: query.slice(0, 100),
      limit: '5',
      rating: 'pg-13',
      bundle: 'messaging_non_clips',
    });

    try {
      const data = (await this.fetchJson(
        `https://api.giphy.com/v1/${kind}/search?${params.toString()}`,
        signal,
      )) as { data?: Array<Record<string, unknown>> };

      const items = Array.isArray(data.data) ? data.data : [];
      if (items.length === 0) {
        return { ok: false, error: `No ${kind} matched "${query}".` };
      }

      const pick = items[Math.floor(Math.random() * items.length)]!;
      const images = (pick['images'] ?? {}) as Record<string, Record<string, unknown> | undefined>;
      const url =
        (typeof images['fixed_height']?.['url'] === 'string' && images['fixed_height']['url']) ||
        (typeof images['original']?.['url'] === 'string' && images['original']['url']) ||
        (typeof pick['url'] === 'string' ? pick['url'] : '');

      if (!url) {
        return { ok: false, error: 'GIPHY returned an unusable media URL.' };
      }

      this.recordSuccess(this.giphyCircuit);
      return {
        ok: true,
        data: {
          url,
          title: String(pick['title'] ?? query).slice(0, 150),
        },
      };
    } catch {
      this.recordFailure(this.giphyCircuit);
      return { ok: false, error: 'Could not reach GIPHY.' };
    }
  }

  private async fetchJson(url: string, callerSignal?: AbortSignal): Promise<unknown> {
    const timeoutSignal = AbortSignal.timeout(LIMITS.TOOLS.MEDIA_HTTP_TIMEOUT_MS);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;

    const res = await this.fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const contentLength = Number(res.headers.get('content-length') ?? 0);
    if (contentLength > MAX_JSON_BYTES) {
      throw new Error('Response exceeded JSON size cap');
    }
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_JSON_BYTES) {
      throw new Error('Response exceeded JSON size cap');
    }
    return JSON.parse(text);
  }

  private recordSuccess(circuit: ProviderCircuit): void {
    circuit.failures = 0;
    circuit.openUntil = 0;
  }

  private recordFailure(circuit: ProviderCircuit): void {
    circuit.failures += 1;
    if (circuit.failures >= CIRCUIT_FAIL_THRESHOLD) {
      circuit.openUntil = Date.now() + CIRCUIT_OPEN_MS;
    }
  }
}
