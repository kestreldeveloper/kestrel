import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { secrets } from '../../config';

// Signing secrets for outgoing webhooks. A secret is `whsec_` + 43 base64url characters (256 random bits). It is shown
// once; the database keeps its sha256 (to tell secrets apart) and the secret encrypted with AES-256-GCM under the
// server key WEBHOOK_SECRET_KEY, bound to the endpoint id (a row copied onto another endpoint does not decrypt).

export const SECRET_FORMAT = /^whsec_[A-Za-z0-9_-]{43}$/;
const ENC_VERSION = 'v1';

/** Where the server key comes from (tests swap it). */
export const webhookKeySettings = { key: (): string => secrets.WEBHOOK_SECRET_KEY };

/** The 32-byte key, or null when WEBHOOK_SECRET_KEY is not set (webhooks are then off). */
export function serverKey(): Buffer | null {
  const raw = webhookKeySettings.key();
  if (!raw) return null;
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  return key.length === 32 ? key : null;
}

export function webhooksConfigured(): boolean {
  return serverKey() !== null;
}

export function newSigningSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

export const secretHash = (secret: string): string => createHash('sha256').update(secret).digest('hex');

function requireKey(): Buffer {
  const key = serverKey();
  if (!key) throw new Error('WEBHOOK_SECRET_KEY is not configured');
  return key;
}

/** `v1.<base64url(iv)>.<base64url(ciphertext)>.<base64url(tag)>`, with the endpoint id as associated data. */
export function encryptSecret(secret: string, endpointId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', requireKey(), iv);
  cipher.setAAD(Buffer.from(endpointId));
  const ct = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [ENC_VERSION, iv.toString('base64url'), ct.toString('base64url'), tag.toString('base64url')].join(
    '.',
  );
}

export function decryptSecret(enc: string, endpointId: string): string {
  const [v, iv, ct, tag] = enc.split('.');
  if (v !== ENC_VERSION || !iv || !ct || !tag) throw new Error('unknown webhook secret format');
  const decipher = createDecipheriv('aes-256-gcm', requireKey(), Buffer.from(iv, 'base64url'), {
    authTagLength: 16,
  });
  decipher.setAAD(Buffer.from(endpointId));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
}

/** hex(HMAC-SHA256(secret, `${t}.${body}`)): the same function as verifyWebhook in the TypeScript and Python SDKs. */
export function signPayload(secret: string, t: number, body: string): string {
  return createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
}

/** The `kestrel-signature` header value. */
export function signatureHeader(secret: string, t: number, body: string): string {
  return `t=${t},v1=${signPayload(secret, t, body)}`;
}
