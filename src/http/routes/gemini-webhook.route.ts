import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Client, SendableChannels } from 'discord.js';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AsyncJobRecord, IJobRepository } from '../../core/ports/storage.port.js';
import { logger } from '../../shared/logger.js';
import { chunkDiscordText } from '../../shared/text.helpers.js';

const REPLAY_WINDOW_MS = 5 * 60 * 1000;

export interface GeminiWebhookRouteOptions {
  webhookSecret?: string;
  discordClient: Client;
  jobRepo: IJobRepository;
}

const payloadSchema = z.object({
  eventId: z.string().min(1).optional(),
  deliveryId: z.string().min(1).optional(),
  interactionId: z.string().min(1).optional(),
  jobId: z.string().min(1).optional(),
  status: z.enum(['completed', 'failed', 'cancelled']),
  outputText: z.string().optional(),
  output: z.object({ text: z.string().optional() }).optional(),
  error: z
    .union([
      z.string(),
      z.object({ message: z.string().optional(), code: z.string().optional() }),
    ])
    .optional(),
});

function getHeader(req: FastifyRequest, names: readonly string[]): string | undefined {
  for (const name of names) {
    const val = req.headers[name];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (Array.isArray(val) && typeof val[0] === 'string' && val[0].trim()) return val[0].trim();
  }
  return undefined;
}

export function verifyWebhookHmac(
  secret: string,
  timestampRaw: string,
  rawBody: Buffer,
  providedHex: string,
): boolean {
  if (!/^[0-9a-fA-F]{64}$/.test(providedHex)) return false;
  const provided = Buffer.from(providedHex, 'hex');
  const expected = createHmac('sha256', secret)
    .update(timestampRaw)
    .update('.')
    .update(rawBody)
    .digest();
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function parseTimestampMs(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return raw.length <= 10 ? n * 1000 : n;
}

async function deliverToDiscord(
  client: Client,
  job: AsyncJobRecord,
  content: string,
): Promise<void> {
  const ch = await client.channels.fetch(job.discordRef.channelId);
  if (!ch || !ch.isSendable()) {
    throw new Error(`Channel ${job.discordRef.channelId} is unavailable`);
  }
  const sendable: SendableChannels = ch;
  const chunks = chunkDiscordText(content, 2000);
  const [first, ...rest] = chunks;
  if (first) {
    await sendable.send({
      content: first,
      reply: job.discordRef.messageId
        ? { messageReference: job.discordRef.messageId, failIfNotExists: false }
        : undefined,
      allowedMentions: { repliedUser: false },
    });
  }
  for (const chunk of rest) {
    await sendable.send({ content: chunk, allowedMentions: { parse: [] } });
  }
}

export const geminiWebhookRoute: FastifyPluginAsync<GeminiWebhookRouteOptions> = async (
  app,
  opts,
) => {
  const log = logger.child({ module: 'gemini-webhook-route' });

  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  app.post('/webhooks/gemini', async (request, reply) => {
    if (!opts.webhookSecret) {
      return reply.code(503).send({ error: 'Webhook receiver not configured.' });
    }
    if (!Buffer.isBuffer(request.body)) {
      return reply.code(400).send({ error: 'Expected raw JSON payload.' });
    }

    const sigHeader = getHeader(request, [
      'x-gemini-signature',
      'x-goog-signature',
      'x-webhook-signature',
    ]);
    let tsRaw = getHeader(request, [
      'x-gemini-timestamp',
      'x-goog-timestamp',
      'x-webhook-timestamp',
    ]);
    let sigHex = sigHeader;

    if (sigHeader?.includes('v1=')) {
      for (const part of sigHeader.split(',')) {
        const [k, v] = part.trim().split('=', 2);
        if (k === 't' && v) tsRaw = v;
        if (k === 'v1' && v) sigHex = v;
      }
    } else if (sigHex?.startsWith('sha256=')) {
      sigHex = sigHex.slice('sha256='.length);
    }

    if (!tsRaw || !sigHex) {
      return reply.code(401).send({ error: 'Missing signature or timestamp headers.' });
    }

    const tsMs = parseTimestampMs(tsRaw);
    if (tsMs === null || Math.abs(Date.now() - tsMs) > REPLAY_WINDOW_MS) {
      return reply.code(401).send({ error: 'Webhook timestamp outside 5-minute replay window.' });
    }

    if (!verifyWebhookHmac(opts.webhookSecret, tsRaw, request.body, sigHex)) {
      return reply.code(401).send({ error: 'Invalid HMAC signature.' });
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(request.body.toString('utf8'));
    } catch {
      return reply.code(400).send({ error: 'Malformed JSON body.' });
    }

    const parsed = payloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid webhook payload.' });
    }

    const data = parsed.data;
    const interactionId = data.interactionId ?? data.jobId;
    if (!interactionId) {
      return reply.code(400).send({ error: 'Missing interactionId or jobId.' });
    }

    const dedupeKey =
      getHeader(request, ['x-gemini-delivery-id', 'x-webhook-id']) ??
      data.eventId ??
      data.deliveryId ??
      `${tsRaw}:${sigHex.slice(0, 16)}`;

    const { job, deduplicated } = await opts.jobRepo.claimWebhookDelivery(interactionId, dedupeKey);
    if (deduplicated) {
      return reply.code(200).send({ ok: true, deduplicated: true });
    }
    if (!job) {
      return reply.code(404).send({ error: 'Job not found.' });
    }

    try {
      if (data.status === 'completed') {
        const text = (data.outputText ?? data.output?.text ?? '').trim() || 'Background job completed.';
        await deliverToDiscord(opts.discordClient, job, text);
        await opts.jobRepo.markCompleted(interactionId, text);
        return reply.code(200).send({ ok: true, interactionId, status: 'completed' });
      }

      const errMsg =
        typeof data.error === 'string'
          ? data.error
          : data.error?.message ?? data.error?.code ?? 'Background job failed.';
      await deliverToDiscord(opts.discordClient, job, `Background job failed: ${errMsg}`);
      await opts.jobRepo.markFailed(interactionId, errMsg);
      return reply.code(200).send({ ok: true, interactionId, status: data.status });
    } catch (err) {
      log.error({ err, interactionId }, 'Failed delivering webhook result to Discord');
      await opts.jobRepo
        .markFailed(interactionId, err instanceof Error ? err.message : String(err))
        .catch(() => undefined);
      return reply.code(500).send({ error: 'Delivery failed.' });
    }
  });
};
