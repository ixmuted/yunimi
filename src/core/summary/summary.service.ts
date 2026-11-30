import {
  FORCED_THINKING_LEVEL,
  GEMINI_REQUIRED_FALLBACK_CHAIN,
  MODELS,
  type ModelId,
} from '../../config/models.config.js';
import { GEMINI_SAFETY_SETTINGS } from '../../config/safety.config.js';
import { logger } from '../../shared/logger.js';
import type {
  IDiscordActionsPort,
  TranscriptMessage,
} from '../ports/discord-actions.port.js';
import type { IFilesPort, UploadedFileRef } from '../ports/files.port.js';
import type { ILlmPort, LlmCitation, LlmMessagePart } from '../ports/llm.port.js';

export type SummaryMode = 'command' | 'tool';

export interface ParsedDiscordMessageLink {
  readonly guildId: string | null;
  readonly channelId: string;
  readonly messageId: string;
}

export interface SummaryResult {
  readonly ok: boolean;
  readonly summary: string;
  readonly sourceKind: 'discord_chat' | 'discord_message_link' | 'youtube' | 'website';
  readonly messageCount?: number;
  readonly aboveCount?: number;
  readonly belowCount?: number;
  readonly uploadedAsTxtFile?: boolean;
  readonly citations: readonly LlmCitation[];
  readonly error?: string;
}

const DISCORD_MSG_LINK_RE =
  /^https?:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/channels\/(@me|\d{17,20})\/(\d{17,20})\/(\d{17,20})(?:[/?#].*)?$/i;

const YOUTUBE_URL_RE =
  /^https?:\/\/(?:(?:www|m|music)\.)?(?:youtube\.com\/(?:watch\?v=|shorts\/|live\/|embed\/)|youtu\.be\/)[\w-]+/i;

const HTTP_URL_RE = /^https?:\/\/[^\s<>()]+$/i;

const MAX_CHAT_MESSAGES = 100;
const LINK_CONTEXT_RADIUS = 50;
const INLINE_TRANSCRIPT_MAX_CHARS = 24_000;

export function parseDiscordMessageLink(raw: string): ParsedDiscordMessageLink | null {
  const m = raw.trim().match(DISCORD_MSG_LINK_RE);
  if (!m) return null;
  return {
    guildId: m[1] === '@me' ? null : m[1]!,
    channelId: m[2]!,
    messageId: m[3]!,
  };
}

export function isYouTubeUrl(raw: string): boolean {
  return YOUTUBE_URL_RE.test(raw.trim());
}

export function isHttpUrl(raw: string): boolean {
  return HTTP_URL_RE.test(raw.trim());
}

export function formatTranscriptTxt(
  channelName: string,
  messages: readonly TranscriptMessage[],
  targetMessageId?: string,
): string {
  const header = [
    `# Discord Channel Transcript: #${channelName}`,
    `# Messages: ${messages.length} (text only, chronological)`,
    '',
  ];
  const lines = messages.map((m) => {
    const marker = targetMessageId && m.id === targetMessageId ? ' [LINKED TARGET]' : '';
    const ts = m.timestampIso.replace('T', ' ').slice(0, 16);
    const clean = m.content.replace(/\s+/g, ' ').trim();
    return `[${ts} UTC] ${m.authorName}${marker}: ${clean}`;
  });
  return [...header, ...lines].join('\n');
}

function buildSystemInstruction(mode: SummaryMode): string {
  if (mode === 'command') {
    return [
      'You are a concise, neutral summarizer.',
      'Produce a clean, generic Discord-formatted summary with:',
      '- **Overview** (1–2 sentences)',
      '- **Key Points** (3–6 short bullets)',
      '- **Decisions / Takeaways** (1–3 bullets if applicable)',
      'Only state facts directly grounded in the provided transcript, video, or webpage. Do not invent details.',
    ].join('\n');
  }
  return [
    'Extract a compact, factual digest of the provided transcript, video, or webpage so another assistant can weave it naturally into her reply.',
    'Return 4–8 dense bullet points capturing the main topics, who said what (if a chat), key conclusions, and any unanswered questions.',
    'Stay strictly grounded in the source.',
  ].join('\n');
}

/**
 * Unified SummaryService powering both `/summary` slash command (generic neutral summary)
 * and the `summary` capability tool (structured digest woven into Yunimi's personality):
 * - Discord chat: last 1..100 text-only messages uploaded as a `.txt` file to Gemini Files API
 * - Discord message link: up to 50 messages above + target + 50 messages below (handles 0 above/below)
 * - YouTube video URLs & Website URLs
 */
export class SummaryService {
  constructor(
    private readonly discord: IDiscordActionsPort,
    private readonly llm: ILlmPort,
    private readonly files: IFilesPort,
    private readonly model: ModelId = MODELS.PRIMARY,
  ) {}

  async summarizeChat(opts: {
    channelId: string;
    callerUserId: string;
    count: number;
    focus?: string;
    mode: SummaryMode;
  }): Promise<SummaryResult> {
    const clamped = Math.max(1, Math.min(MAX_CHAT_MESSAGES, Math.trunc(opts.count || 30)));
    const fetched = await this.discord.fetchRecentTextMessages(
      opts.channelId,
      opts.callerUserId,
      clamped,
    );
    if (!fetched.ok) {
      return {
        ok: false,
        summary: '',
        sourceKind: 'discord_chat',
        citations: [],
        error: fetched.error,
      };
    }

    if (fetched.data.messages.length === 0) {
      return {
        ok: false,
        summary: '',
        sourceKind: 'discord_chat',
        messageCount: 0,
        citations: [],
        error: 'No text messages were found in this channel to summarize.',
      };
    }

    const transcript = formatTranscriptTxt(fetched.data.channelName, fetched.data.messages);
    const prompt = [
      `Summarize the attached Discord chat transcript (${fetched.data.messages.length} text messages from #${fetched.data.channelName}).`,
      opts.focus ? `Focus specifically on: ${opts.focus}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const res = await this.runTxtSummary(transcript, `chat-${opts.channelId}.txt`, prompt, opts.mode);
    return {
      ...res,
      sourceKind: 'discord_chat',
      messageCount: fetched.data.messages.length,
    };
  }

  async summarizeMessageLink(opts: {
    link: string;
    callerUserId: string;
    focus?: string;
    mode: SummaryMode;
  }): Promise<SummaryResult> {
    const parsed = parseDiscordMessageLink(opts.link);
    if (!parsed) {
      return {
        ok: false,
        summary: '',
        sourceKind: 'discord_message_link',
        citations: [],
        error: 'Invalid Discord message link.',
      };
    }

    const fetched = await this.discord.fetchTextMessagesAround(
      parsed.guildId,
      parsed.channelId,
      parsed.messageId,
      opts.callerUserId,
      LINK_CONTEXT_RADIUS,
    );
    if (!fetched.ok) {
      return {
        ok: false,
        summary: '',
        sourceKind: 'discord_message_link',
        citations: [],
        error: fetched.error,
      };
    }

    if (fetched.data.messages.length === 0) {
      return {
        ok: false,
        summary: '',
        sourceKind: 'discord_message_link',
        messageCount: 0,
        aboveCount: 0,
        belowCount: 0,
        citations: [],
        error: 'No text messages were found around that message link.',
      };
    }

    const transcript = formatTranscriptTxt(
      fetched.data.channelName,
      fetched.data.messages,
      parsed.messageId,
    );

    const contextNote =
      fetched.data.aboveCount === 0 && fetched.data.belowCount === 0
        ? 'Note: Only the linked message itself exists (no messages above or below).'
        : fetched.data.aboveCount === 0
          ? `Note: No messages exist above the linked message (${fetched.data.belowCount} messages below).`
          : fetched.data.belowCount === 0
            ? `Note: No messages exist below the linked message (${fetched.data.aboveCount} messages above).`
            : `Context window: ${fetched.data.aboveCount} messages above and ${fetched.data.belowCount} messages below the linked target message.`;

    const prompt = [
      `Summarize the attached Discord conversation around the [LINKED TARGET] message in #${fetched.data.channelName}.`,
      contextNote,
      opts.focus ? `Focus specifically on: ${opts.focus}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const res = await this.runTxtSummary(
      transcript,
      `context-${parsed.messageId}.txt`,
      prompt,
      opts.mode,
    );
    return {
      ...res,
      sourceKind: 'discord_message_link',
      messageCount: fetched.data.messages.length,
      aboveCount: fetched.data.aboveCount,
      belowCount: fetched.data.belowCount,
    };
  }

  async summarizeUrl(opts: {
    url: string;
    focus?: string;
    mode: SummaryMode;
  }): Promise<SummaryResult> {
    const cleanUrl = opts.url.trim();
    if (!isHttpUrl(cleanUrl)) {
      return {
        ok: false,
        summary: '',
        sourceKind: 'website',
        citations: [],
        error: 'Please provide a valid http(s) URL.',
      };
    }

    const youtube = isYouTubeUrl(cleanUrl);
    const parts: LlmMessagePart[] = [];

    if (youtube) {
      parts.push({
        type: 'media',
        media: {
          kind: 'url',
          uri: cleanUrl,
          mimeType: 'video/mp4',
          fileName: 'youtube-video',
          resolution: 'low',
        },
      });
    }

    const prompt = [
      youtube
        ? `Summarize this YouTube video: ${cleanUrl}`
        : `Summarize the contents of this webpage: ${cleanUrl}`,
      opts.focus ? `Focus specifically on: ${opts.focus}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    parts.push({ type: 'text', text: prompt });

    try {
      // Always prefer Gemini primary for URL/YouTube summaries so url_context + google_search
      // run together (and if it falls back to Gemma 4, 0 custom tools allow google_search grounding).
      const res = await this.llm.createInteraction({
        model: MODELS.PRIMARY,
        fallbackChain: GEMINI_REQUIRED_FALLBACK_CHAIN,
        systemInstruction: buildSystemInstruction(opts.mode),
        input: [{ role: 'user', parts }],
        enableUrlContext: true,
        enableGoogleSearch: true,
        thinkingLevel: FORCED_THINKING_LEVEL,
        maxOutputTokens: 1_200,
        safetySettings: GEMINI_SAFETY_SETTINGS,
      });

      return {
        ok: true,
        summary: res.text.trim() || 'Could not generate a summary.',
        sourceKind: youtube ? 'youtube' : 'website',
        citations: res.citations,
      };
    } catch (err) {
      logger.warn({ err, url: cleanUrl }, 'URL summarization failed');
      return {
        ok: false,
        summary: '',
        sourceKind: youtube ? 'youtube' : 'website',
        citations: [],
        error: "Couldn't read or summarize that link right now.",
      };
    }
  }

  private async runTxtSummary(
    transcript: string,
    fileName: string,
    prompt: string,
    mode: SummaryMode,
  ): Promise<Pick<SummaryResult, 'ok' | 'summary' | 'uploadedAsTxtFile' | 'citations' | 'error'>> {
    let uploaded: UploadedFileRef | null = null;
    // Inline compact transcripts directly to save 2 Files API round-trips (upload + delete)
    // and ensure Gemma 4 fallback can also read the transcript.
    if (transcript.length > INLINE_TRANSCRIPT_MAX_CHARS) {
      try {
        uploaded = await this.files.uploadTextBuffer(transcript, fileName);
      } catch (err) {
        logger.warn({ err, fileName }, 'Gemini Files .txt upload failed; falling back to inline text');
      }
    }

    try {
      const parts: LlmMessagePart[] = uploaded?.uri
        ? [
            {
              type: 'media',
              media: {
                kind: 'file_uri',
                uri: uploaded.uri,
                mimeType: 'text/plain',
                fileName,
              },
            },
            { type: 'text', text: prompt },
          ]
        : [
            {
              type: 'text',
              text: `${prompt}\n\n<transcript>\n${transcript.slice(0, 48_000)}\n</transcript>`,
            },
          ];

      const res = await this.llm.createInteraction({
        model: this.model,
        fallbackChain: GEMINI_REQUIRED_FALLBACK_CHAIN,
        systemInstruction: buildSystemInstruction(mode),
        input: [{ role: 'user', parts }],
        statelessFallbackInput: [
          {
            role: 'user',
            parts: [
              {
                type: 'text',
                text: `${prompt}\n\n<transcript>\n${transcript.slice(0, 24_000)}\n</transcript>`,
              },
            ],
          },
        ],
        enableUrlContext: false,
        enableGoogleSearch: false,
        thinkingLevel: FORCED_THINKING_LEVEL,
        maxOutputTokens: 1_200,
        safetySettings: GEMINI_SAFETY_SETTINGS,
      });

      return {
        ok: true,
        summary: res.text.trim() || 'No summary generated.',
        uploadedAsTxtFile: Boolean(uploaded?.uri),
        citations: res.citations,
      };
    } catch (err) {
      logger.warn({ err, fileName }, 'Chat transcript summarization failed');
      return {
        ok: false,
        summary: '',
        uploadedAsTxtFile: Boolean(uploaded?.uri),
        citations: [],
        error: "Couldn't summarize that chat right now.",
      };
    } finally {
      if (uploaded?.name) {
        void this.files.deleteFile(uploaded.name).catch(() => undefined);
      }
    }
  }
}
