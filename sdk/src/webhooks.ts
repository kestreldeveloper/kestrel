// Verifying Kestrel webhooks. Each delivery carries
//   kestrel-signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, `${t}.${rawBody}`)>
// where the key is the whole signing secret string (whsec_...). Verify against the RAW request body (before any JSON
// parsing), and reject old timestamps so a captured delivery cannot be replayed later. Uses Web Crypto only, so it
// runs in Node 18+, Bun, Deno, workers and browsers.

export const DEFAULT_TOLERANCE_SEC = 300;

const enc = new TextEncoder();

function toBytes(body: string | Uint8Array): Uint8Array {
  return typeof body === 'string' ? enc.encode(body) : body;
}

async function hmacHex(secret: string, t: number, body: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const b = toBytes(body);
  const msg = new Uint8Array(String(t).length + 1 + b.length);
  msg.set(enc.encode(`${t}.`), 0);
  msg.set(b, String(t).length + 1);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  return Array.from(sig, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** Compares two strings in time that depends only on their length. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Splits the header into its timestamp and v1 signatures; null when it is malformed. */
export function parseSignatureHeader(header: string): { t: number; v1: string[] } | null {
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) return null;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't') {
      if (!/^\d{1,12}$/.test(v) || t !== null) return null;
      t = Number(v);
    } else if (k === 'v1') {
      if (/^[0-9a-f]{64}$/.test(v)) v1.push(v);
    }
  }
  if (t === null || v1.length === 0) return null;
  return { t, v1 };
}

/** The header value Kestrel sends (for tests and local tools). */
export async function signWebhook(secret: string, t: number, body: string | Uint8Array): Promise<string> {
  return `t=${t},v1=${await hmacHex(secret, t, body)}`;
}

/**
 * True when `header` (the kestrel-signature value) is a valid signature of `body` with `secret` and its timestamp is
 * within `toleranceSec` of `nowSec`. Never throws on bad input; a missing or malformed header is false.
 */
export async function verifyWebhook(
  secret: string,
  header: string | null | undefined,
  body: string | Uint8Array,
  toleranceSec: number = DEFAULT_TOLERANCE_SEC,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!secret || !header) return false;
  const parsed = parseSignatureHeader(header);
  if (!parsed) return false;
  if (Math.abs(nowSec - parsed.t) > toleranceSec) return false;
  const want = await hmacHex(secret, parsed.t, body);
  let ok = false;
  for (const v of parsed.v1) if (constantTimeEqual(v, want)) ok = true;
  return ok;
}
