import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { batchKeySettings, decryptEmail, encryptEmail } from '../batches/crypto';

// The private link holds an order id and a 256-bit token derived from the server key, so nothing that opens a card is
// stored: a retry sends the same link, and a database copy alone opens nothing.

const INFO = 'kestrel.card-link.v1';

function linkKey(): Buffer {
  const raw = batchKeySettings.key();
  if (!raw) throw new Error('BATCH_EMAIL_KEY is not configured');
  return Buffer.from(hkdfSync('sha256', raw, '', INFO, 32));
}

export const mac = (label: string, value: string): string =>
  createHmac('sha256', linkKey()).update(`${label}:${value}`).digest('base64url');

export const linkToken = (orderId: string): string => mac('link', orderId);

export function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The recipient email while the link waits, bound to its order (an order id is never a batch id). */
export const sealEmail = (email: string, orderId: string): string => encryptEmail(email, orderId, 0);
export const openEmail = (enc: string, orderId: string): string => decryptEmail(enc, orderId, 0);
