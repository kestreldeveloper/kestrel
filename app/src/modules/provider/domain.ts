import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { ProviderError } from './types';

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** Provider ids: short, url-safe, never a path. */
export const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** HMAC-SHA256 over timestamp, method, path and body (each request signed once). */
export function signRequest(
  secret: string,
  timestamp: string,
  method: string,
  path: string,
  body: string,
): string {
  return createHmac('sha256', secret).update(`${timestamp}\n${method}\n${path}\n${body}`).digest('hex');
}

/** HMAC-SHA256 of the raw body, compared in constant time. */
export function verifyWebhook(secret: string, body: Buffer, signature: unknown): boolean {
  if (!secret || typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

/** JSON.parse that keeps every number as its exact decimal text (money never passes through a float). */
export function parseProviderJson(raw: string): unknown {
  return JSON.parse(
    raw.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (token) =>
      token.startsWith('"') ? token : JSON.stringify(token),
    ),
  );
}

/** Decimal text to base units; any digit past `decimals` rounds UP (the buyer never underpays an invoice). */
export function decimalToUnits(text: string, decimals: number): bigint {
  if (!/^\d+(\.\d+)?$/.test(text)) throw new ProviderError('unknown', 'invalid_response');
  const [whole = '0', fraction = ''] = text.split('.');
  let units =
    BigInt(whole) * 10n ** BigInt(decimals) +
    BigInt(fraction.slice(0, decimals).padEnd(decimals, '0') || '0');
  if (/[1-9]/.test(fraction.slice(decimals))) units += 1n;
  return units;
}

export const microsToDecimal = (micros: bigint) =>
  `${micros / 1_000_000n}.${(micros % 1_000_000n).toString().padStart(6, '0')}`;

/** Reads at most `max` bytes of a response body; larger answers are refused as invalid. */
export async function readLimited(response: Response, max = 1024 * 1024): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new ProviderError('unknown', 'invalid_response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.length;
    if (size > max) {
      await reader.cancel();
      throw new ProviderError('unknown', 'invalid_response');
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Fee on a face value: bps rounded up plus flat. */
export const providerFee = (amountMicros: bigint, feeBps: number, flatMicros: bigint) =>
  (amountMicros * BigInt(feeBps) + 9_999n) / 10_000n + flatMicros;
