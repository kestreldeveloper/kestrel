import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { secrets } from '../../config';

// Recipient emails of a bulk batch wait between upload and payment (approvals can take hours), so they are kept
// encrypted with AES-256-GCM under BATCH_EMAIL_KEY, bound to (batch id, row number): a value copied onto another row
// does not decrypt. When the row's Provider invoice is created the value is cleared; only the email hash stays.

const ENC_VERSION = 'v1';

/** Where the key comes from (tests swap it). */
export const batchKeySettings = { key: (): string => secrets.BATCH_EMAIL_KEY };

function key(): Buffer | null {
  const raw = batchKeySettings.key();
  if (!raw) return null;
  const k = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  return k.length === 32 ? k : null;
}

export const batchesConfigured = (): boolean => key() !== null;

function requireKey(): Buffer {
  const k = key();
  if (!k) throw new Error('BATCH_EMAIL_KEY is not configured');
  return k;
}

const aad = (batchId: string, rowNo: number) => Buffer.from(`${batchId}:${rowNo}`);

export function encryptEmail(email: string, batchId: string, rowNo: number): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', requireKey(), iv);
  cipher.setAAD(aad(batchId, rowNo));
  const ct = Buffer.concat([cipher.update(email, 'utf8'), cipher.final()]);
  return [
    ENC_VERSION,
    iv.toString('base64url'),
    ct.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
  ].join('.');
}

export function decryptEmail(enc: string, batchId: string, rowNo: number): string {
  const [v, iv, ct, tag] = enc.split('.');
  if (v !== ENC_VERSION || !iv || !ct || !tag) throw new Error('unknown batch email format');
  const decipher = createDecipheriv('aes-256-gcm', requireKey(), Buffer.from(iv, 'base64url'), {
    authTagLength: 16,
  });
  decipher.setAAD(aad(batchId, rowNo));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
}
