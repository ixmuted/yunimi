import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto';
import type { Db } from 'mongodb';
import { logger } from './logger.js';

export type ApiKeyProvider = 'groq' | 'gemini';

export interface ApiKeyCryptoContext {
  readonly userId: string;
  readonly provider: ApiKeyProvider;
}

interface CryptoKeyDoc {
  _id: string;
  algorithm: 'rsa-2048-oaep-sha256';
  wrappedPrivateKeyPem: string;
  publicKeyPem: string;
  createdAt: Date;
}

const ENVELOPE_PREFIX = 'v2:rsa2048';
const CRYPTO_DOC_ID = 'user_api_keys_rsa2048';
const RSA_MODULUS_BITS = 2048;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizePem(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('-----BEGIN')) {
    return trimmed.replace(/\\n/g, '\n');
  }
  // Support base64-encoded PEM in single-line env vars (e.g. Render)
  const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
  if (decoded.includes('-----BEGIN')) {
    return decoded;
  }
  throw new Error('API_KEY_RSA_PRIVATE_KEY is not a valid PEM or base64-encoded PEM');
}

function deriveMasterKey(secretMaterial: string): Buffer {
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(secretMaterial, 'utf8'),
      Buffer.from('yunimi:rsa2048:master-salt:v1', 'utf8'),
      Buffer.from('yunimi:api-key-kek', 'utf8'),
      32,
    ),
  );
}

function wrapPemWithMasterKey(pem: string, masterKey: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey, iv);
  cipher.setAAD(Buffer.from(CRYPTO_DOC_ID, 'utf8'));
  const enc = Buffer.concat([cipher.update(pem, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

function unwrapPemWithMasterKey(wrapped: string, masterKey: Buffer): string {
  const parts = wrapped.split(':');
  if (parts.length !== 3) {
    throw new Error('Corrupted wrapped RSA private key');
  }
  const iv = Buffer.from(parts[0]!, 'base64');
  const tag = Buffer.from(parts[1]!, 'base64');
  const enc = Buffer.from(parts[2]!, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', masterKey, iv);
  decipher.setAAD(Buffer.from(CRYPTO_DOC_ID, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

/**
 * Encrypts per-user API keys at rest using hybrid RSA-2048 (OAEP-SHA256) + AES-256-GCM
 * envelope encryption with AAD bound to `userId:provider` and a SHA-256 integrity hash.
 */
export class ApiKeyCryptoService {
  private constructor(
    private readonly publicKey: KeyObject,
    private readonly privateKey: KeyObject,
  ) {}

  /** Creates an instance from an explicit RSA-2048 private key PEM (or generates one for tests). */
  static fromPrivateKeyPem(privateKeyPem?: string): ApiKeyCryptoService {
    if (privateKeyPem) {
      const priv = createPrivateKey(normalizePem(privateKeyPem));
      const pub = createPublicKey(priv);
      return new ApiKeyCryptoService(pub, priv);
    }
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: RSA_MODULUS_BITS,
    });
    return new ApiKeyCryptoService(publicKey, privateKey);
  }

  /**
   * Initializes RSA-2048 encryption for production:
   * - Uses `API_KEY_RSA_PRIVATE_KEY` from env if configured.
   * - Otherwise loads or persists a wrapped RSA-2048 keypair in MongoDB `_system_crypto`
   *   so encrypted user keys survive restarts/redeploys with zero manual setup.
   */
  static async initialize(opts: {
    rsaPrivateKeyPem?: string;
    db?: Db | null;
    masterSecret: string;
  }): Promise<ApiKeyCryptoService> {
    if (opts.rsaPrivateKeyPem) {
      return ApiKeyCryptoService.fromPrivateKeyPem(opts.rsaPrivateKeyPem);
    }

    const masterKey = deriveMasterKey(opts.masterSecret);
    if (opts.db) {
      const col = opts.db.collection<CryptoKeyDoc>('_system_crypto');
      const existing = await col.findOne({ _id: CRYPTO_DOC_ID });
      if (existing?.wrappedPrivateKeyPem) {
        const pem = unwrapPemWithMasterKey(existing.wrappedPrivateKeyPem, masterKey);
        return ApiKeyCryptoService.fromPrivateKeyPem(pem);
      }

      const { publicKey, privateKey } = generateKeyPairSync('rsa', {
        modulusLength: RSA_MODULUS_BITS,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      const wrapped = wrapPemWithMasterKey(privateKey, masterKey);
      try {
        await col.insertOne({
          _id: CRYPTO_DOC_ID,
          algorithm: 'rsa-2048-oaep-sha256',
          wrappedPrivateKeyPem: wrapped,
          publicKeyPem: publicKey,
          createdAt: new Date(),
        });
        logger.info('Generated and persisted RSA-2048 keypair for user API key encryption');
        return ApiKeyCryptoService.fromPrivateKeyPem(privateKey);
      } catch (err: unknown) {
        const code = (err as { code?: number } | null)?.code;
        if (code === 11000) {
          const raced = await col.findOne({ _id: CRYPTO_DOC_ID });
          if (raced?.wrappedPrivateKeyPem) {
            const pem = unwrapPemWithMasterKey(raced.wrappedPrivateKeyPem, masterKey);
            return ApiKeyCryptoService.fromPrivateKeyPem(pem);
          }
        }
        throw err;
      }
    }

    return ApiKeyCryptoService.fromPrivateKeyPem();
  }

  static isEncryptedPayload(value: string | null | undefined): boolean {
    return typeof value === 'string' && value.startsWith(`${ENVELOPE_PREFIX}:`);
  }

  /** Returns a SHA-256 hex fingerprint of an API key (never reversible). */
  hashKey(plaintext: string): string {
    return sha256Hex(plaintext.trim());
  }

  /**
   * Envelope format:
   * `v2:rsa2048:<b64(rsaOaepSha256(dek))>:<b64(iv)>:<b64(gcmTag)>:<b64(ciphertext)>:<sha256Hex>`
   */
  encrypt(plaintext: string, ctx: ApiKeyCryptoContext): string {
    const clean = plaintext.trim();
    const dek = randomBytes(32);
    const iv = randomBytes(12);
    const aad = Buffer.from(`${ctx.userId}:${ctx.provider}`, 'utf8');

    const cipher = createCipheriv('aes-256-gcm', dek, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const wrappedDek = publicEncrypt(
      {
        key: this.publicKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      dek,
    );

    const integrityHash = sha256Hex(`${ctx.userId}:${ctx.provider}:${clean}`);
    return [
      ENVELOPE_PREFIX,
      wrappedDek.toString('base64'),
      iv.toString('base64'),
      authTag.toString('base64'),
      ciphertext.toString('base64'),
      integrityHash,
    ].join(':');
  }

  decrypt(encoded: string, ctx: ApiKeyCryptoContext): string | null {
    if (!ApiKeyCryptoService.isEncryptedPayload(encoded)) {
      return encoded;
    }

    // Format: v2 : rsa2048 : wrappedDek : iv : authTag : ciphertext : integrityHash (7 colon parts)
    const parts = encoded.split(':');
    if (parts.length !== 7) {
      return null;
    }

    try {
      const wrappedDek = Buffer.from(parts[2]!, 'base64');
      const iv = Buffer.from(parts[3]!, 'base64');
      const authTag = Buffer.from(parts[4]!, 'base64');
      const ciphertext = Buffer.from(parts[5]!, 'base64');
      const expectedHash = parts[6]!;

      const dek = privateDecrypt(
        {
          key: this.privateKey,
          padding: constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: 'sha256',
        },
        wrappedDek,
      );

      const aad = Buffer.from(`${ctx.userId}:${ctx.provider}`, 'utf8');
      const decipher = createDecipheriv('aes-256-gcm', dek, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(authTag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
        'utf8',
      );

      const actualHash = sha256Hex(`${ctx.userId}:${ctx.provider}:${plaintext}`);
      const aBuf = Buffer.from(actualHash, 'hex');
      const bBuf = Buffer.from(expectedHash, 'hex');
      if (aBuf.length !== bBuf.length || !timingSafeEqual(aBuf, bBuf)) {
        return null;
      }

      return plaintext;
    } catch {
      return null;
    }
  }
}
