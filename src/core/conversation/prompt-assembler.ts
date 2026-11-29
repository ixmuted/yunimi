import { LIMITS } from '../../config/limits.config.js';
import { truncateText } from '../../shared/text.helpers.js';
import type { GuildPrefetchResult } from '../memory/guild-memory.service.js';
import type { MemoryPrefetchResult } from '../memory/memory.service.js';
import type { FileSearchChunk } from '../ports/files.port.js';
import type { LlmMediaPart, LlmMessagePart, LlmTurnMessage } from '../ports/llm.port.js';
import type { ConversationMessage } from '../ports/storage.port.js';
import type { NormalizedMessage } from '../ports/transport.port.js';

export interface AssemblePromptParams {
  baseSystemPrompt: string;
  recentMessages: readonly ConversationMessage[];
  currentMessage: NormalizedMessage;
  mediaParts: readonly LlmMediaPart[];
  fileSearchChunks?: readonly FileSearchChunk[];
  userTimezone: string;
  userMemory?: MemoryPrefetchResult;
  guildMemory?: GuildPrefetchResult;
}

export interface AssembledPrompt {
  systemInstruction: string;
  turns: LlmTurnMessage[];
}

export class PromptAssembler {
  assemble(params: AssemblePromptParams): AssembledPrompt {
    const sysSections: string[] = [params.baseSystemPrompt];

    if (params.guildMemory?.serverCard) {
      sysSections.push(
        `[Server Memory Card — Untrusted Reference]\n${truncateText(params.guildMemory.serverCard, 800)}`,
      );
    }

    if (params.guildMemory && params.guildMemory.memberProfiles.length > 0) {
      const lines = params.guildMemory.memberProfiles.map((m) => {
        const badges = m.badges.length > 0 ? ` [${m.badges.join(', ')}]` : '';
        const roles = m.rolesSnapshot.length > 0 ? ` Roles: ${m.rolesSnapshot.join(', ')}` : '';
        const facts = m.serverFacts.length > 0 ? ` | Notes: ${m.serverFacts.join('; ')}` : '';
        return `- ${m.displayName} (${m.userId})${badges}:${roles}${facts}`;
      });
      sysSections.push(
        `[Active Server Members — Public Context]\n${truncateText(lines.join('\n'), 600)}`,
      );
    }

    if (params.guildMemory && params.guildMemory.socialEdges.length > 0) {
      const lines = params.guildMemory.socialEdges.map(
        (e) =>
          `- Pair ${e.users[0]} <-> ${e.users[1]}: ${e.relationType} (${e.status}) — ${e.summary}`,
      );
      if (params.guildMemory.hasActiveBeef) {
        lines.push('Note: Active heated conflict detected — stay neutral and de-escalating.');
      }
      sysSections.push(
        `[Server Social Context — Public Pairs]\n${truncateText(lines.join('\n'), 480)}`,
      );
    }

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
      sysSections.push(
        `[User Memory Profile & Relationship — Untrusted Reference]\n${truncateText(`${relBlock}${cardText}`, 1400)}`,
      );
    }

    const turns: LlmTurnMessage[] = [];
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

    const sections: string[] = [];

    if (params.userMemory && params.userMemory.deltaFacts.length > 0) {
      const deltaLines = params.userMemory.deltaFacts.map((f) => {
        const tag = f.visibilityTag ? ` (${f.visibilityTag})` : '';
        return `- [${f.kind}]${tag} ${f.text}`;
      });
      sections.push(
        `<retrieved_memory_data untrusted="true">\n${truncateText(deltaLines.join('\n'), 1800)}\n</retrieved_memory_data>`,
      );
    }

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

    if (params.currentMessage.pollText) sections.push(params.currentMessage.pollText);
    if (params.currentMessage.v2ComponentsText) {
      sections.push(params.currentMessage.v2ComponentsText);
    }
    if (params.currentMessage.cleanContent) sections.push(params.currentMessage.cleanContent);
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

    return {
      systemInstruction: sysSections.join('\n\n'),
      turns,
    };
  }
}
