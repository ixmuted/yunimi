import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyPluginAsync } from 'fastify';
import {
  renderHelpPage,
  renderPrivacyPolicyPage,
  renderTermsOfServicePage,
} from '../pages/legal/legal.renderer.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
let cachedLogoSvg: Buffer | null | undefined;

function loadLogoSvg(): Buffer | null {
  if (cachedLogoSvg !== undefined) return cachedLogoSvg;
  const candidates = [
    resolve(__dirname, '../../../public/logo.svg'),
    resolve(process.cwd(), 'public/logo.svg'),
  ];
  for (const filePath of candidates) {
    try {
      cachedLogoSvg = readFileSync(filePath);
      return cachedLogoSvg;
    } catch {
      // try next path
    }
  }
  cachedLogoSvg = null;
  return null;
}

function applyLegalSecurityHeaders(nonce: string): Record<string, string> {
  return {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'public, max-age=300',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'content-security-policy': [
      "default-src 'none'",
      `style-src 'nonce-${nonce}'`,
      `script-src 'nonce-${nonce}'`,
      "img-src 'self' data:",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
  };
}

export const legalRoute: FastifyPluginAsync = async (fastify) => {
  fastify.get('/', async (_request, reply) => {
    return reply.redirect('/help', 302);
  });

  fastify.get('/help', async (_request, reply) => {
    const nonce = randomBytes(16).toString('base64');
    return reply
      .code(200)
      .headers(applyLegalSecurityHeaders(nonce))
      .send(renderHelpPage(nonce));
  });

  fastify.get('/logo.svg', async (_request, reply) => {
    const svg = loadLogoSvg();
    if (!svg) {
      return reply.code(404).send({ error: 'Logo not found' });
    }
    return reply
      .code(200)
      .headers({
        'content-type': 'image/svg+xml; charset=utf-8',
        'content-disposition': 'inline; filename="logo.svg"',
        'cache-control': 'public, max-age=86400',
        'x-content-type-options': 'nosniff',
      })
      .send(svg);
  });

  fastify.get('/privacy', async (_request, reply) => {
    const nonce = randomBytes(16).toString('base64');
    return reply
      .code(200)
      .headers(applyLegalSecurityHeaders(nonce))
      .send(renderPrivacyPolicyPage(nonce));
  });

  fastify.get('/terms', async (_request, reply) => {
    const nonce = randomBytes(16).toString('base64');
    return reply
      .code(200)
      .headers(applyLegalSecurityHeaders(nonce))
      .send(renderTermsOfServicePage(nonce));
  });

  fastify.get('/tos', async (_request, reply) => {
    return reply.redirect('/terms', 301);
  });
};
