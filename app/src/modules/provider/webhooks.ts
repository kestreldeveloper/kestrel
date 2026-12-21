import type { Hono } from 'hono';
import { secrets } from '../../config';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { getRedis } from '../../lib/redis';
import { identifier, parseProviderJson, record, sha256, verifyWebhook } from './domain';

export const MAX_BODY = 64 * 1024;
/** Seen event ids are kept this long (well past the 2-day run); the Postgres store replaces this in todo 05. */
const SEEN_TTL_SEC = 14 * 24 * 3600;

/** Injectable for tests. */
export const webhookSettings = { secret: () => secrets.PROVIDER_WEBHOOK_SECRET };

export type ProviderEvent = {
  eventId: string;
  type: string;
  cardId: string | null;
  invoiceId: string | null;
};

/** Keeps allowlisted ids only: no card number, CVV, expiry or codes ever reach storage or logs. */
export function sanitizeEvent(value: unknown): ProviderEvent {
  const v = record(value);
  const data = record(v.data);
  const eventId = v.id ?? v.event_id;
  const type = v.type ?? v.event;
  if (!identifier(eventId) || typeof type !== 'string' || !/^[a-z][a-z0-9_.]{1,63}$/.test(type))
    throw new Error('bad event');
  const cardId = data.card_id ?? data.cardId;
  // izipay (D7): Kestrel's invoice id is the izipay card id, so a card event also names its invoice; a top-up event
  // names the top-up payment's invoice (its topup_id) and the card
  const invoiceId = data.invoice_id ?? data.invoiceId ?? data.topup_id ?? cardId;
  return {
    eventId,
    type,
    cardId: identifier(cardId) ? cardId : null,
    invoiceId: identifier(invoiceId) ? invoiceId : null,
  };
}

/**
 * POST /v1/webhooks/provider. The raw body is read before any JSON parsing and capped at 64 KB; the HMAC is checked
 * in constant time; a repeated event id with the same payload is 200, with a different payload 409. A webhook is a
 * hint: fulfilment-svc still reads the Provider's status before acting on it.
 */
export function providerWebhooks(app: Hono<Env>): void {
  app.post('/v1/webhooks/provider', async (c) => {
    c.header('cache-control', 'no-store');
    if (Number(c.req.header('content-length') ?? '0') > MAX_BODY)
      throw new AppError('VALIDATION', 'Payload too large.', 413);
    const raw = Buffer.from(await c.req.arrayBuffer());
    if (raw.length > MAX_BODY) throw new AppError('VALIDATION', 'Payload too large.', 413);
    // izipay signs the raw body in X-Izipay-Signature (X-Izipay-Timestamp is not signed)
    const signature = c.req.header('x-izipay-signature') ?? c.req.header('x-provider-signature');
    if (!verifyWebhook(webhookSettings.secret(), raw, signature))
      throw new AppError('UNAUTHENTICATED', 'Invalid signature.');
    let event: ProviderEvent;
    try {
      event = sanitizeEvent(parseProviderJson(raw.toString('utf8')));
    } catch {
      throw new AppError('VALIDATION', 'Invalid card event.');
    }
    const hash = sha256(raw);
    const redis = getRedis();
    const seenKey = `provider:event:${event.eventId}`;
    if (!(await redis.set(seenKey, hash, 'EX', SEEN_TTL_SEC, 'NX'))) {
      if ((await redis.get(seenKey)) !== hash)
        throw new AppError('CONFLICT', 'This card event ID already has a different payload.', 409);
      return c.json({ received: true as const, duplicate: true });
    }
    await redis.rpush('provider:events', JSON.stringify({ ...event, hash, at: Date.now() }));
    return c.json({ received: true as const, duplicate: false });
  });
}
