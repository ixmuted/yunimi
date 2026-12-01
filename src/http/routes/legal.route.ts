import { randomBytes } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import {
  renderPrivacyPolicyPage,
  renderTermsOfServicePage,
} from '../pages/legal.renderer.js';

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
