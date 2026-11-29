import { LIMITS } from '../../config/limits.config.js';
import { truncateText } from '../../shared/text.helpers.js';
import type { FileSearchChunk } from '../ports/files.port.js';
import type { LlmMediaPart, LlmMessagePart, LlmTurnMessage } from '../ports/llm.port.js';
import type { ConversationMessage } from '../ports/storage.port.js';
import type { NormalizedMessage } from '../ports/transport.port.js';

export interface AssemblePromptParams {
  recentMessages: readonly ConversationMessage[];
  currentMessage: NormalizedMessage;
  mediaParts: readonly LlmMediaPart[];
  fileSearchChunks?: readonly FileSearchChunk[];
  userTimezone: string;
}

/**
 * Assembles turns in static-first order for Gemini 4 implicit context caching
 * (system prompt -> fixed tools -> latest 10 messages -> current user turn).
 */
export class PromptAssembler {
  assemble(params: AssemblePromptParams): LlmTurnMessage[] {
    const turns: LlmTurnMessage[] = [];

    // 1. Latest 10 conversation messages (sliding window)
    const windowed = params.recentMessages.slice(-LIMITS.CONTEXT.MAX_RECENT_MESSAGES);
    for (const msg of windowed) {
      const prefix =
        msg.role === 'user' && msg.authorName ? `[${msg.authorName}]: ` : '';
      turns.push({
        role: msg.role,
        parts: [
          {
            type: 'text',
            text: truncateText(`${prefix}${msg.content}`, LIMITS.CONTEXT.MAX_CHARS_PER_MESSAGE),
          },
        ],
      });
    }

    // 2. Current user turn text blocks
    const sections: string[] = [];
    sections.push(
      `[User: ${params.currentMessage.authorName} (@${params.currentMessage.authorUsername}) | TZ: ${params.userTimezone}]`,
    );

    if (params.currentMessage.replyContext) {
      const r = params.currentMessage.replyContext;
      const replyLines = [
        `[Replying to ${r.authorName} (@${r.authorUsername}) | Sent: ${r.timestampIso}]`,
        r.content,
      ];
      if (r.embedsText) replyLines.push(r.embedsText);
      if (r.forwardedText) replyLines.push(r.forwardedText);
      sections.push(replyLines.filter(Boolean).join('\n'));
    }

    if (params.currentMessage.forwards.length > 0) {
      params.currentMessage.forwards.forEach((fwd, idx) => {
        const hdr = fwd.timestampIso
          ? `[Forwarded #${idx + 1} | Sent: ${fwd.timestampIso}]`
          : `[Forwarded #${idx + 1}]`;
        const body = [fwd.content, fwd.embedsText, fwd.componentsText]
          .filter(Boolean)
          .join('\n');
        sections.push(`${hdr}\n${body || '(Empty forwarded message)'}`);
      });
    }

    if (params.currentMessage.pollText) {
      sections.push(params.currentMessage.pollText);
    }

    if (params.currentMessage.v2ComponentsText) {
      sections.push(params.currentMessage.v2ComponentsText);
    }

    if (params.currentMessage.cleanContent) {
      sections.push(params.currentMessage.cleanContent);
    }

    if (params.currentMessage.mentionsBlock) {
      sections.push(params.currentMessage.mentionsBlock);
    }

    if (params.fileSearchChunks && params.fileSearchChunks.length > 0) {
      const snippets = params.fileSearchChunks
        .map((c, i) => `(${i + 1}) ${c.sourceTitle ?? 'Doc'}: ${c.text}`)
        .join('\n');
      sections.push(`[Knowledge Base Context]\n${snippets}`);
    }

    const currentParts: LlmMessagePart[] = [
      {
        type: 'text',
        text: truncateText(
          sections.filter(Boolean).join('\n\n'),
          LIMITS.CONTEXT.MAX_CHARS_PER_MESSAGE * 2,
        ),
      },
    ];

    // 3. Owner-Server multimodal parts (already gated & bounded by MediaRouterService)
    for (const media of params.mediaParts) {
      currentParts.push({ type: 'media', media });
    }

    turns.push({ role: 'user', parts: currentParts });
    return turns;
  }
}
