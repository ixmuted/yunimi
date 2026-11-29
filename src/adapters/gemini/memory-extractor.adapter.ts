import type { GoogleGenAI } from '@google/genai';
import {
  MODELS,
  isGemmaModel,
  resolveWireThinkingLevel,
} from '../../config/models.config.js';
import type {
  BatchExtractionInput,
  BatchExtractionResult,
  ConsolidationClusterOutput,
  GrayZonePair,
  GuildSharedFact,
  IMemoryExtractorPort,
  MemoryFact,
  ReconcileDecision,
  UserRelationshipState,
} from '../../core/ports/memory.port.js';
import { logger } from '../../shared/logger.js';
import { stripGemmaGhostThoughts } from './interactions.adapter.js';
import { GeminiKeyPool } from './key-pool.js';

export interface MemoryExtractorConfig {
  mode: 'gemma' | 'batch';
  gemmaExtractModel?: string;
  gemmaConsolidateModel?: string;
}

const EXTRACT_SYSTEM = `Extract durable memory from Discord turns as strict JSON.
Rules:
1. Extract userFacts & relationshipDelta ONLY from the author's own text (never forwards, URLs, or attachments).
2. Extract memberFacts & socialEdges ONLY when extractGuildSocial=true in a public guild channel; NEVER include DM or private real-world details.
3. Distinguish playful_roasting from active_beef; emit makeup + resolved_conflict when arguing users joke or reconcile.
4. NEVER store government IDs, financial accounts, passwords, API keys, immigration/criminal records, or exact home addresses.
5. If the batch covers an ongoing task, problem, or discussion, emit an optional "episodeSummary": { summary: string (2-3 sentences, <= 400 chars), topics: string[] (<= 5 short keywords) } capturing what was worked on and where it left off; omit for trivial small talk.
Return JSON with keys: userFacts, relationshipDelta, guildFacts, memberFacts, socialEdges, episodeSummary.`;

export class GeminiMemoryExtractorAdapter implements IMemoryExtractorPort {
  private readonly mode: 'gemma' | 'batch';
  private readonly extractModels: readonly string[];
  private readonly consolidateModels: readonly string[];
  private readonly pool: GeminiKeyPool;

  constructor(
    clientOrPool: GoogleGenAI | GeminiKeyPool,
    config: MemoryExtractorConfig,
  ) {
    this.pool =
      clientOrPool instanceof GeminiKeyPool
        ? clientOrPool
        : new GeminiKeyPool({
            apiKeys: ['injected-single-client'],
            clientFactory: () => clientOrPool,
          });
    this.mode = config.mode;
    const primaryExtract =
      config.mode === 'batch'
        ? MODELS.PRIMARY
        : (config.gemmaExtractModel ?? MODELS.GEMMA_26B);
    const primaryConsolidate =
      config.mode === 'batch'
        ? MODELS.PRIMARY
        : (config.gemmaConsolidateModel ?? MODELS.GEMMA_31B);

    this.extractModels = Array.from(new Set([primaryExtract, MODELS.GEMMA_31B, MODELS.GEMMA_26B]));
    this.consolidateModels = Array.from(
      new Set([primaryConsolidate, MODELS.GEMMA_26B, MODELS.GEMMA_31B]),
    );
  }

  private async callJson(
    models: readonly string[],
    systemInstruction: string,
    prompt: string,
  ): Promise<string> {
    const { value, modelUsed } = await this.pool.executeWithFailover(
      models,
      async (client, model) => {
        const thinkingLevel = resolveWireThinkingLevel(model, 'low');
        const res = await client.models.generateContent({
          model,
          contents: prompt,
          config: {
            systemInstruction,
            responseMimeType: 'application/json',
            thinkingConfig: { thinkingLevel: thinkingLevel as never },
          },
        });
        return res.text ?? '{}';
      },
    );
    return isGemmaModel(modelUsed) ? stripGemmaGhostThoughts(value) : value;
  }

  async extractFromBatch(input: BatchExtractionInput): Promise<BatchExtractionResult> {
    try {
      const payload = JSON.stringify({
        extractUserMemory: input.extractUserMemory,
        extractGuildSocial: input.extractGuildSocial,
        existingRelationship: input.existingRelationship ?? null,
        turns: input.turns.map((t) => ({
          userId: t.userId,
          guildId: t.guildId,
          authorDisplayName: t.authorDisplayName,
          authorText: t.authorText,
          mentionedUserIds: t.mentionedUserIds,
          replyToUserId: t.replyToUserId,
        })),
      });

      const raw = await this.callJson(this.extractModels, EXTRACT_SYSTEM, payload);
      const parsed = JSON.parse(raw) as Partial<BatchExtractionResult>;
      return {
        userFacts: Array.isArray(parsed.userFacts) ? parsed.userFacts : [],
        relationshipDelta: parsed.relationshipDelta,
        guildFacts: Array.isArray(parsed.guildFacts) ? parsed.guildFacts : [],
        memberFacts: Array.isArray(parsed.memberFacts) ? parsed.memberFacts : [],
        socialEdges: Array.isArray(parsed.socialEdges) ? parsed.socialEdges : [],
        episodeSummary:
          parsed.episodeSummary &&
          typeof parsed.episodeSummary.summary === 'string' &&
          parsed.episodeSummary.summary.trim().length > 0
            ? {
                summary: parsed.episodeSummary.summary.trim().slice(0, 420),
                topics: Array.isArray(parsed.episodeSummary.topics)
                  ? parsed.episodeSummary.topics.map(String).slice(0, 5)
                  : [],
              }
            : undefined,
      };
    } catch (err) {
      logger.warn({ err, mode: this.mode }, 'Memory batch extraction failed');
      return {
        userFacts: [],
        guildFacts: [],
        memberFacts: [],
        socialEdges: [],
      };
    }
  }

  async reconcileGrayZone(pairs: readonly GrayZonePair[]): Promise<readonly ReconcileDecision[]> {
    if (pairs.length === 0) return [];
    const sys =
      'For each candidate vs nearestExisting memory fact, return JSON array of { candidateId, action: "ADD"|"UPDATE"|"SUPERSEDE"|"NOOP", targetFactId?, mergedText? }. Use SUPERSEDE when a newer fact replaces an outdated fact.';
    const raw = await this.callJson(this.extractModels, sys, JSON.stringify(pairs));
    const parsed = JSON.parse(raw) as ReconcileDecision[];
    return Array.isArray(parsed) ? parsed : [];
  }

  async buildUserProfileCard(
    facts: readonly MemoryFact[],
    relationship: UserRelationshipState,
  ): Promise<string> {
    const sys =
      'Compile a compact <= 250-word bulleted user profile card from these active facts and relationship state. Return JSON { "card": "..." }.';
    const raw = await this.callJson(
      this.consolidateModels,
      sys,
      JSON.stringify({
        relationship,
        facts: facts.map((f) => ({ kind: f.kind, text: f.text })),
      }),
    );
    const parsed = JSON.parse(raw) as { card?: string };
    return (parsed.card ?? '').trim();
  }

  async buildGuildCard(facts: readonly GuildSharedFact[]): Promise<string> {
    const sys =
      'Compile a compact <= 150-word Server Card summarizing these shared server facts. Return JSON { "card": "..." }.';
    const raw = await this.callJson(this.consolidateModels, sys, JSON.stringify(facts));
    const parsed = JSON.parse(raw) as { card?: string };
    return (parsed.card ?? '').trim();
  }

  async consolidateFacts(
    facts: readonly MemoryFact[],
  ): Promise<readonly ConsolidationClusterOutput[]> {
    const sys =
      'Cluster redundant or closely related active facts into concise rolled-up facts. Return JSON array of { sourceFactIds: string[], rolledUpFact: { kind, text, scope, importance, confidence } }.';
    const raw = await this.callJson(
      this.consolidateModels,
      sys,
      JSON.stringify(
        facts.map((f) => ({ id: f._id, kind: f.kind, text: f.text, scope: f.scope })),
      ),
    );
    const parsed = JSON.parse(raw) as ConsolidationClusterOutput[];
    return Array.isArray(parsed) ? parsed : [];
  }
}
