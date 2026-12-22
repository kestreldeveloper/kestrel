import { randomBytes, randomInt } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull, lte, or, sum } from 'drizzle-orm';
import { config } from '../../config';
import { type DbOrTx, getDb } from '../../db/client';
import { cardLinks, cards, orders } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { slidingHit } from '../../lib/ratelimit';
import { getRedis } from '../../lib/redis';
import { batchesConfigured } from '../batches/crypto';
import { emailHashOf } from '../batches/rows';
import { type CardDetails, getProvider, ProviderError } from '../provider';
import { linkToken, mac, openEmail, sameText, sealEmail } from './crypto';
import { mailConfigured, sendMail } from './mailer';
import { cardCodeMail, cardReadyMail } from './templates';

// How a recipient gets their card. Once the card is loaded, the worker emails them a private link (no card number in
// it). On the page they confirm the address and get a 6-digit code at that same address; the code opens a 15-minute
// session, and only that session reads the card from the Provider. The number passes through memory: it is never
// stored, cached or logged. The buyer has the order id but neither the link nor the inbox.

const ORDER_ID = /^ord_[0-9a-f]{32}$/;
export const CODE_TTL_SEC = 600;
export const CODE_TRIES = 5;
export const SESSION_TTL_SEC = 900;
const HOUR = 3_600;
const DAY = 86_400;

/** Injectable for tests. */
export const deliverySettings = {
  now: () => Date.now(),
  newCode: () => String(randomInt(0, 1_000_000)).padStart(6, '0'),
  perPass: 5,
};

/** Same transaction or right after the order row: the recipient waits encrypted until the link is sent. */
export async function saveRecipient(orderId: string, email: string, db: DbOrTx = getDb()): Promise<void> {
  // only possible outside production live writes, which refuse to boot without the key (config.ts)
  if (!batchesConfigured()) return;
  await db
    .insert(cardLinks)
    .values({
      orderId,
      emailEnc: sealEmail(email.trim().toLowerCase(), orderId),
      // the clock the sweep reads: the database default has microseconds, so a new row could look not yet due
      nextAt: new Date(deliverySettings.now()),
    })
    .onConflictDoNothing();
}

/** The link's secret sits after `#`: browsers never send it to a server, so no access log holds it. */
export const cardLink = (orderId: string): string =>
  `${config.CARD_LINK_ORIGIN}/card#${orderId}.${linkToken(orderId)}`;

const SWEEP_LOCK = 'delivery:sweep';

/** Emails the link of every loaded card that still waits for it, and forgets recipients of orders that ended. */
export async function sendCardLinks(): Promise<number> {
  const db = getDb();
  const ended = db
    .select({ id: orders.id })
    .from(orders)
    .where(inArray(orders.status, ['expired', 'refunded', 'unfunded']));
  await db
    .update(cardLinks)
    .set({ emailEnc: null })
    .where(and(isNotNull(cardLinks.emailEnc), inArray(cardLinks.orderId, ended)));
  if (!mailConfigured() || !batchesConfigured()) return 0;
  const redis = getRedis();
  // one pass at a time: a slow mail service must not take every money worker slot
  if (!(await redis.set(SWEEP_LOCK, '1', 'EX', 60, 'NX'))) return 0;
  let sent = 0;
  try {
    const due = await db
      .select({
        orderId: cardLinks.orderId,
        emailEnc: cardLinks.emailEnc,
        attempts: cardLinks.attempts,
        productId: cards.productId,
        amountMicros: cards.amountMicros,
      })
      .from(cardLinks)
      .innerJoin(orders, eq(orders.id, cardLinks.orderId))
      .innerJoin(cards, eq(cards.orderId, cardLinks.orderId))
      .where(
        and(
          isNotNull(cardLinks.emailEnc),
          lte(cardLinks.nextAt, new Date(deliverySettings.now())),
          eq(orders.status, 'fulfilled'),
          eq(orders.leg, 'card'),
          or(eq(orders.topupRequired, true), inArray(cards.status, ['delivered', 'activated'])),
        ),
      )
      .orderBy(asc(cardLinks.nextAt))
      .limit(deliverySettings.perPass);
    for (const r of due) {
      const attempts = r.attempts + 1;
      try {
        await sendMail({
          to: openEmail(r.emailEnc as string, r.orderId),
          ...cardReadyMail({
            orderId: r.orderId,
            productId: r.productId,
            amountMicros: r.amountMicros,
            link: cardLink(r.orderId),
          }),
          // a retry after a lost answer is not a second email
          // the version goes up with the wording: the mail service refuses a known key with another body
          idemKey: `card-link/v2/${r.orderId}`,
        });
      } catch (err) {
        const waitSec = Math.min(HOUR, 30 * 2 ** Math.min(attempts, 7));
        await db
          .update(cardLinks)
          .set({ attempts, nextAt: new Date(deliverySettings.now() + waitSec * 1000) })
          .where(eq(cardLinks.orderId, r.orderId));
        logger.warn({ orderId: r.orderId, attempts, err: (err as Error).message }, 'card link not sent');
        if (attempts >= 3)
          await sendAlert(
            'delivery:card-link',
            'critical',
            'Card links are not going out: a loaded card has no email yet. Retried automatically.',
            { orderId: r.orderId, attempts },
          );
        // the next ones would most likely fail the same way
        break;
      }
      await db
        .update(cardLinks)
        .set({ attempts, sentAt: new Date(deliverySettings.now()), emailEnc: null })
        .where(eq(cardLinks.orderId, r.orderId));
      sent++;
    }
  } finally {
    await redis.del(SWEEP_LOCK).catch(() => undefined);
  }
  return sent;
}

const unknownLink = () => new AppError('NOT_FOUND', 'This card link is not valid.');

async function limit(key: string, windowSec: number, points: number) {
  const { count } = await slidingHit(key, windowSec, points);
  if (count > points) throw new AppError('RATE_LIMITED', 'Too many attempts. Please try again later.');
}

async function linkedCard(orderId: string, token: string) {
  if (!batchesConfigured() || !ORDER_ID.test(orderId) || !sameText(token, linkToken(orderId)))
    throw unknownLink();
  return loadedCard(orderId);
}

async function loadedCard(orderId: string) {
  const [row] = await getDb()
    .select({
      emailHash: orders.recipientEmailHash,
      providerCardId: cards.providerCardId,
      last4: cards.last4,
      productId: cards.productId,
      amountMicros: cards.amountMicros,
    })
    .from(orders)
    .innerJoin(cards, eq(cards.orderId, orders.id))
    .where(and(eq(orders.id, orderId), eq(orders.status, 'fulfilled'), eq(orders.leg, 'card')));
  if (!row) throw unknownLink();
  return row;
}

const codeKey = (orderId: string) => `delivery:code:${orderId}`;
const sessionKey = (session: string) => `delivery:session:${mac('session', session)}`;

/** Emails a fresh code to the recipient. The address must be the one the card was sent to. */
export async function sendCode(orderId: string, token: string, email: string): Promise<void> {
  const card = await linkedCard(orderId, token);
  await limit(`card-email:${orderId}`, HOUR, 10);
  if (!sameText(emailHashOf(email), card.emailHash))
    throw new AppError('VALIDATION', 'Use the email address this link was sent to.');
  await limit(`card-code:h:${orderId}`, HOUR, 5);
  await limit(`card-code:d:${orderId}`, DAY, 10);
  const code = deliverySettings.newCode();
  const redis = getRedis();
  await redis
    .multi()
    .del(codeKey(orderId))
    .hset(codeKey(orderId), { hash: mac('code', `${orderId}:${code}`), tries: '0' })
    .expire(codeKey(orderId), CODE_TTL_SEC)
    .exec();
  try {
    await sendMail({ to: email.trim().toLowerCase(), ...cardCodeMail(code) });
  } catch (err) {
    await redis.del(codeKey(orderId));
    logger.warn({ orderId, err: (err as Error).message }, 'card code not sent');
    throw new AppError('UPSTREAM_UNAVAILABLE', 'We could not send the code. Please try again shortly.', 503);
  }
}

/** One atomic try: a wrong code uses one of its tries, a right one is spent. 1 right, 0 wrong, -1 none left. */
const TRY = `
local h = redis.call('HGET', KEYS[1], 'hash')
if not h then return -1 end
if h == ARGV[1] then redis.call('DEL', KEYS[1]) return 1 end
if redis.call('HINCRBY', KEYS[1], 'tries', 1) >= tonumber(ARGV[2]) then redis.call('DEL', KEYS[1]) end
return 0`;

export async function openCard(orderId: string, token: string, code: string) {
  const card = await linkedCard(orderId, token);
  const r = Number(
    await getRedis().eval(TRY, 1, codeKey(orderId), mac('code', `${orderId}:${code}`), String(CODE_TRIES)),
  );
  if (r !== 1)
    throw new AppError(
      'VALIDATION',
      r === 0 ? 'That code is not right.' : 'That code has expired. Ask for a new one.',
    );
  // everything put on the card so far; a card that came loaded has no load payments
  const [loads] = await getDb()
    .select({ total: sum(orders.amountMicros) })
    .from(orders)
    .where(and(eq(orders.parentOrderId, orderId), eq(orders.leg, 'topup'), eq(orders.status, 'fulfilled')));
  const session = randomBytes(32).toString('base64url');
  await getRedis().set(sessionKey(session), orderId, 'EX', SESSION_TTL_SEC);
  return {
    session,
    expiresInSec: SESSION_TTL_SEC,
    card: {
      productId: card.productId,
      last4: card.last4,
      amountMicros: loads?.total ?? card.amountMicros.toString(),
    },
  };
}

export async function readCard(session: string): Promise<CardDetails> {
  if (!batchesConfigured()) throw unknownLink();
  const orderId = await getRedis().get(sessionKey(session));
  if (!orderId) throw new AppError('UNAUTHENTICATED', 'This page has timed out. Ask for a new code.', 401);
  await limit(`card-read:${orderId}`, HOUR, 20);
  const card = await loadedCard(orderId);
  try {
    return await getProvider().details(card.providerCardId);
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    logger.warn({ orderId, code: err.code }, 'card details unavailable');
    throw new AppError(
      'UPSTREAM_UNAVAILABLE',
      'The card is not available right now. Try again shortly.',
      503,
    );
  }
}
