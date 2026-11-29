// Pure hexagonal port — ZERO HTTP/Discord imports.

export interface GifMediaResult {
  url: string;
  title: string;
}

export interface MemeMediaResult {
  url: string;
  title: string;
  subreddit: string;
  postLink: string;
}

export type MediaSearchResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

export interface IMediaSearchPort {
  isGiphyConfigured(): boolean;
  searchGif(query: string, signal?: AbortSignal): Promise<MediaSearchResult<GifMediaResult>>;
  searchSticker(query: string, signal?: AbortSignal): Promise<MediaSearchResult<GifMediaResult>>;
  fetchMeme(subreddit?: string, signal?: AbortSignal): Promise<MediaSearchResult<MemeMediaResult>>;
}
