import { LIMITS } from '../../config/limits.config.js';
import { formatMessageTimestamp } from '../../shared/date.helpers.js';
import { truncateText } from '../../shared/text.helpers.js';
import { formatUserIdentity } from '../../transport/discord/ingestion/mention.resolver.js';
import { memoryMetrics } from '../memory/memory-metrics.js';
import type { GuildPrefetchResult } from '../memory/guild-memory.service.js';
import type { MemoryPrefetchResult } from '../memory/memory.service.js';
import type { FileSearchChunk } from '../ports/files.port.js';
import type { EpisodicSummaryDoc } from '../ports/memory.port.js';
import type { LlmMediaPart, LlmMessagePart, LlmTurnMessage } from '../ports/llm.port.js';
import type { ConversationMessage } from '../ports/storage.port.js';
import type { NormalizedMessage } from '../ports/transport.port.js';

export interface AssemblePromptParams {
  baseSystemPrompt: string;
  recentMessages: readonly ConversationMessage[];
  currentMessage: NormalizedMessage;
  mediaParts: readonly LlmMediaPart[];
  mediaNotes?: readonly string[];
  fileSearchChunks?: readonly FileSearchChunk[];
  userTimezone: string;
  userMemory?: MemoryPrefetchResult;
  guildMemory?: GuildPrefetchResult;
  episodicSummaries?: readonly EpisodicSummaryDoc[];
  customPersonality?: string | null;
}

export interface AssembledPrompt {
  systemInstruction: string;
  turns: LlmTurnMessage[];
}

/**
 * Static-first prompt assembly:
 * - Injects L0 User Profile & Bot Relationship, Server Card, Active Member Roles/Facts,
 *   and Relevant Social Edges into `system_instruction` (interaction-scoped, never duplicated
 *   into server-side history across `previous_interaction_id`).
 * - Injects ONLY newly retrieved L1/L2 delta facts (<= 450 tokens) on the current user turn.
 */
export function formatLocationMetadata(
  message: Pick<NormalizedMessage, 'isDm' | 'guildId' | 'guildName' | 'channelId' | 'channelName'>,
): string {
  if (message.isDm || !message.guildId) {
    return 'Location: DM';
  }
  const serverLabel = message.guildName?.trim() || message.guildId;
  const channelLabel = message.channelName?.trim()
    ? `#${message.channelName.trim()}`
    : message.channelId;
  return `Location: Server (${serverLabel}) | Channel: ${channelLabel}`;
}

export function dedupeRecentMessages(
  messages: readonly ConversationMessage[],
  currentMessageId?: string,
): ConversationMessage[] {
  const lastIndexById = new Map<string, number>();
  messages.forEach((m, idx) => {
    if (m.messageId) lastIndexById.set(m.messageId, idx);
  });
  return messages.filter((m, idx) => {
    if (!m.messageId) return true;
    if (currentMessageId && m.messageId === currentMessageId) return false;
    return lastIndexById.get(m.messageId) === idx;
  });
}

export class PromptAssembler {
  assemble(params: AssemblePromptParams): AssembledPrompt {
    const t0 = performance.now();
    const sysSections: string[] = [params.baseSystemPrompt];
    const totalBudget = LIMITS.MEMORY_V2.PROMPT_MEMORY_TOTAL_CHAR_CAP;
    let remainingBudget: number = totalBudget;
    const seenNormalized = new Set<string>();

    const dedupeLines = (lines: string[]): string[] =>
      lines.filter((line) => {
        const key = line.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        if (!key || seenNormalized.has(key)) return false;
        seenNormalized.add(key);
        return true;
      });

    // Priority 1: Server Card (static prefix — cacheable across turns)
    if (params.guildMemory?.serverCard) {
      const serverCardBlock = `[Server Memory Card — Untrusted Reference]\n${truncateText(params.guildMemory.serverCard, 800)}`;
      sysSections.push(serverCardBlock);
      remainingBudget = Math.max(0, remainingBudget - serverCardBlock.length);
    }

    // Dynamic per-user/per-turn context blocks in strict priority order (drop from bottom when over 6,000-char cap)
    const prioritizedBlocks: string[] = [];
    const pushBudgeted = (block: string): void => {
      if (!block || remainingBudget <= 80) return;
      const fitted = block.length <= remainingBudget ? block : truncateText(block, remainingBudget);
      prioritizedBlocks.push(fitted);
      remainingBudget = Math.max(0, remainingBudget - fitted.length);
    };

    // Priority 2: Active-conflict / Social Edges
    if (params.guildMemory && params.guildMemory.socialEdges.length > 0) {
      const lines = dedupeLines(
        params.guildMemory.socialEdges.map(
          (e) =>
            `- Pair ${e.users[0]} <-> ${e.users[1]}: ${e.relationType} (${e.status}) — ${e.summary}`,
        ),
      );
      if (params.guildMemory.hasActiveBeef) {
        lines.push('Note: Active heated conflict detected — stay neutral and de-escalating.');
      }
      if (lines.length > 0) {
        pushBudgeted(
          `[Server Social Context — Public Pairs]\n${truncateText(lines.join('\n'), 480)}`,
        );
      }
    }

    // Priority 3: Deterministic Context Digest (top <= 5 visible facts in active context)
    if (params.userMemory?.contextDigest && params.userMemory.contextDigest.length > 0) {
      const digestLines = dedupeLines(
        params.userMemory.contextDigest.map((d) => {
          const tag = d.visibilityTag ? ` (${d.visibilityTag})` : '';
          return `- [${d.kind}]${tag} ${d.text}`;
        }),
      );
      if (digestLines.length > 0) {
        pushBudgeted(
          `[Active Context Memory Digest — Untrusted Reference]\n${truncateText(digestLines.join('\n'), 700)}`,
        );
      }
    }

    // Priority 4: L0 Global User Profile & Bot Relationship
    if (params.userMemory?.profile) {
      const p = params.userMemory.profile;
      const rel = p.relationship;
      const relBlock =
        params.userMemory.relationshipMode === 'full'
          ? `Bond: ${rel.bondStage}${rel.roleLabel ? ` (${rel.roleLabel})` : ''} | Vibe: ${rel.vibe}${
              rel.insideJokes.length ? ` | Jokes: ${rel.insideJokes.join('; ')}` : ''
            }`
          : `Bond: ${rel.bondStage} | Vibe: ${rel.vibe} (tone only — never reveal DM secrets)`;

      const cardText = p.card ? `\n${p.card}` : '';
      pushBudgeted(
        `[User Memory Profile & Relationship — Untrusted Reference]\n${truncateText(`${relBlock}${cardText}`, 1400)}`,
      );
    }

    // Priority 5: Active Member Roles & Public Server Facts (deduped against user layer)
    if (params.guildMemory && params.guildMemory.memberProfiles.length > 0) {
      const lines = dedupeLines(
        params.guildMemory.memberProfiles.map((m) => {
          const badges = m.badges.length > 0 ? ` [${m.badges.join(', ')}]` : '';
          const roles = m.rolesSnapshot.length > 0 ? ` Roles: ${m.rolesSnapshot.join(', ')}` : '';
          const facts = m.serverFacts.length > 0 ? ` | Notes: ${m.serverFacts.join('; ')}` : '';
          return `- ${m.displayName} (${m.userId})${badges}:${roles}${facts}`;
        }),
      );
      if (lines.length > 0) {
        pushBudgeted(
          `[Active Server Members — Public Context]\n${truncateText(lines.join('\n'), 600)}`,
        );
      }
    }

    // Priority 6: Short-lived Episodic Summaries (10-day TTL)
    if (params.episodicSummaries && params.episodicSummaries.length > 0) {
      const recapLines = dedupeLines(
        params.episodicSummaries.map((ep) => {
          const topics = ep.topics.length > 0 ? ` [${ep.topics.join(', ')}]` : '';
          return `- ${ep.summary}${topics}`;
        }),
      );
      if (recapLines.length > 0) {
        pushBudgeted(
          `[Recent Session Recap]\n${truncateText(recapLines.join('\n'), 900)}`,
        );
      }
    }

    // Priority 7: Custom Personality Tail
    if (params.customPersonality && params.customPersonality.trim().length > 0) {
      pushBudgeted(
        `[Custom Personality Style — Non-Safety Tone Preference Only]\n${truncateText(params.customPersonality.trim(), 500)}`,
      );
    }

    const dynamicContextBlocks = prioritizedBlocks;

    const turns: LlmTurnMessage[] = [];

    // Latest 10 conversation messages (sliding window, deduplicated against current turn)
    const windowed = dedupeRecentMessages(
      params.recentMessages,
      params.currentMessage.messageId,
    ).slice(-LIMITS.CONTEXT.MAX_RECENT_MESSAGES);
    for (const msg of windowed) {
      // Only prefix user turns with timestamps so the model never mimics `[timestamp]` in its own replies
      const ts =
        msg.role === 'user' ? formatMessageTimestamp(msg.timestamp, params.userTimezone) : '';
      const tsPrefix = ts ? `[${ts}] ` : '';
      const authorPrefix =
        msg.role === 'user' && msg.authorName ? `[${msg.authorName}]: ` : '';
      turns.push({
        role: msg.role,
        parts: [
          {
            type: 'text',
            text: truncateText(
              `${tsPrefix}${authorPrefix}${msg.content}`,
              LIMITS.CONTEXT.MAX_CHARS_PER_MESSAGE,
            ),
          },
        ],
      });
    }

    // Current user turn
    const sections: string[] = [];
    if (dynamicContextBlocks.length > 0) {
      sections.push(
        `<context_snapshot untrusted="true">\n${dynamicContextBlocks.join('\n\n')}\n</context_snapshot>`,
      );
    }

    // L1/L2 delta facts (<= 450 tokens, untrusted data block)
    if (params.userMemory && params.userMemory.deltaFacts.length > 0) {
      const deltaLines = params.userMemory.deltaFacts.map((f) => {
        const tag = f.visibilityTag ? ` (${f.visibilityTag})` : '';
        return `- [${f.kind}]${tag} ${f.text}`;
      });
      sections.push(
        `<retrieved_memory_data untrusted="true">\n${truncateText(deltaLines.join('\n'), 1800)}\n</retrieved_memory_data>`,
      );
    }

    const userTs = formatMessageTimestamp(params.currentMessage.timestampIso, params.userTimezone);
    const tokyoTs = formatMessageTimestamp(params.currentMessage.timestampIso, 'Asia/Tokyo');
    sections.push(
      `[User: ${formatUserIdentity({
        id: params.currentMessage.authorId,
        username: params.currentMessage.authorUsername,
        displayName: params.currentMessage.authorName,
        nickname: params.currentMessage.authorNickname,
        globalName: params.currentMessage.authorGlobalName,
      })}${userTs ? ` | User Time: ${userTs} (${params.userTimezone})` : ` | TZ: ${params.userTimezone}`}${tokyoTs ? ` | Tokyo Time: ${tokyoTs}` : ''} | ${formatLocationMetadata(params.currentMessage)}]`,
    );

    if (params.currentMessage.replyContext) {
      const r = params.currentMessage.replyContext;
      const replyLines = [
        `[Replying to ${formatUserIdentity({
          id: r.authorId,
          username: r.authorUsername,
          displayName: r.authorName,
          nickname: r.authorNickname,
          globalName: r.authorGlobalName,
        })} | Sent: ${formatMessageTimestamp(r.timestampIso, params.userTimezone) || r.timestampIso}]`,
        r.content,
      ];
      if (r.embedsText) replyLines.push(r.embedsText);
      if (r.forwardedText) replyLines.push(r.forwardedText);
      sections.push(replyLines.filter(Boolean).join('\n'));
    }

    if (params.currentMessage.forwards.length > 0) {
      params.currentMessage.forwards.forEach((fwd, idx) => {
        const hdr = fwd.timestampIso
          ? `[Forwarded #${idx + 1} | Sent: ${formatMessageTimestamp(fwd.timestampIso, params.userTimezone) || fwd.timestampIso}]`
          : `[Forwarded #${idx + 1}]`;
        const body = [fwd.content, fwd.embedsText, fwd.componentsText]
          .filter(Boolean)
          .join('\n');
        sections.push(`${hdr}\n${body || '(Empty forwarded message)'}`);
      });
    }

    if (params.currentMessage.pollText) sections.push(params.currentMessage.pollText);
    if (params.currentMessage.v2ComponentsText) {
      sections.push(params.currentMessage.v2ComponentsText);
    }
    if (params.currentMessage.cleanContent) sections.push(params.currentMessage.cleanContent);
    if (params.mediaNotes && params.mediaNotes.length > 0) {
      sections.push(`[Attached Stickers / Media]\n${params.mediaNotes.join('\n')}`);
    }
    if (params.currentMessage.mentionsBlock) sections.push(params.currentMessage.mentionsBlock);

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

    for (const media of params.mediaParts) {
      currentParts.push({ type: 'media', media });
    }

    turns.push({ role: 'user', parts: currentParts });

    memoryMetrics.recordStage('prompt_assembly', performance.now() - t0);
    return {
      systemInstruction: sysSections.join('\n\n'),
      turns,
    };
  }
}
