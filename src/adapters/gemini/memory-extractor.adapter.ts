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
import { GeminiRetryCircuit } from './retry-circuit.js';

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
Return JSON with keys: userFacts, relationshipDelta, guildFacts, memberFacts, socialEdges.`;

export class GeminiMemoryExtractorAdapter implements IMemoryExtractorPort {
  private readonly mode: 'gemma' | 'batch';
  private readonly extractModel: string;
  private readonly consolidateModel: string;
  private readonly circuit: GeminiRetryCircuit;

  constructor(
    private readonly client: GoogleGenAI,
    config: MemoryExtractorConfig,
    circuit?: GeminiRetryCircuit,
  ) {
    this.mode = config.mode;
    this.extractModel =
      config.mode === 'batch'
        ? MODELS.PRIMARY
        : (config.gemmaExtractModel ?? MODELS.GEMMA_26B);
    this.consolidateModel =
      config.mode === 'batch'
        ? MODELS.PRIMARY
        : (config.gemmaConsolidateModel ?? MODELS.GEMMA_31B);
    this.circuit = circuit ?? new GeminiRetryCircuit({ name: 'memory-extractor', maxRetries: 2 });
  }

  private async callJson(model: string, systemInstruction: string, prompt: string): Promise<string> {
    const thinkingLevel = resolveWireThinkingLevel(model, 'low');
    const res = await this.circuit.execute(() =>
      this.client.models.generateContent({
        model,
        contents: prompt,
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          thinkingConfig: { thinkingLevel: thinkingLevel as never },
        },
      }),
    );
    const raw = res.text ?? '{}';
    return isGemmaModel(model) ? stripGemmaGhostThoughts(raw) : raw;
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

      const raw = await this.callJson(this.extractModel, EXTRACT_SYSTEM, payload);
      const parsed = JSON.parse(raw) as Partial<BatchExtractionResult>;
      return {
        userFacts: Array.isArray(parsed.userFacts) ? parsed.userFacts : [],
        relationshipDelta: parsed.relationshipDelta,
        guildFacts: Array.isArray(parsed.guildFacts) ? parsed.guildFacts : [],
        memberFacts: Array.isArray(parsed.memberFacts) ? parsed.memberFacts : [],
        socialEdges: Array.isArray(parsed.socialEdges) ? parsed.socialEdges : [],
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
    const raw = await this.callJson(this.extractModel, sys, JSON.stringify(pairs));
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
      this.consolidateModel,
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
    const raw = await this.callJson(this.consolidateModel, sys, JSON.stringify(facts));
    const parsed = JSON.parse(raw) as { card?: string };
    return (parsed.card ?? '').trim();
  }

  async consolidateFacts(
    facts: readonly MemoryFact[],
  ): Promise<readonly ConsolidationClusterOutput[]> {
    const sys =
      'Cluster redundant or closely related active facts into concise rolled-up facts. Return JSON array of { sourceFactIds: string[], rolledUpFact: { kind, text, scope, importance, confidence } }.';
    const raw = await this.callJson(
      this.consolidateModel,
      sys,
      JSON.stringify(
        facts.map((f) => ({ id: f._id, kind: f.kind, text: f.text, scope: f.scope })),
      ),
    );
    const parsed = JSON.parse(raw) as ConsolidationClusterOutput[];
    return Array.isArray(parsed) ? parsed : [];
  }
}
