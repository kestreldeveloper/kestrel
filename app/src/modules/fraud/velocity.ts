import { config } from '../../config';
import { getRedis } from '../../lib/redis';

// Velocity (spec section 7): rolling 24 h counts per buyer wallet, per recipient email hash and per client IP, kept
// in Redis sorted sets (member = order id, score = time). Counted when an order is built; an expired order still
// counts, so re-quoting cannot be used to get round the limits.

const DAY_MS = 24 * 3_600_000;
const key = (kind: string, id: string) => `fraud:vel:${kind}:${id}`;

export type VelocitySubject = { buyer: string; emailHash: string; ip: string | null };
export type VelocityRefusal = 'wallet_cards' | 'wallet_usd' | 'email_cards' | 'ip_cards' | null;

async function windowOf(k: string, now: number): Promise<{ n: number; usd: bigint }> {
  const redis = getRedis();
  await redis.zremrangebyscore(k, '-inf', String(now - DAY_MS));
  const members = await redis.zrange(k, '0', '-1');
  let usd = 0n;
  for (const m of members) usd += BigInt(m.split(':')[1] ?? '0');
  return { n: members.length, usd };
}

/** Would one more card of `amountMicros` break a limit? */
export async function checkVelocity(
  s: VelocitySubject,
  amountMicros: bigint,
  now = Date.now(),
): Promise<VelocityRefusal> {
  const wallet = await windowOf(key('w', s.buyer.toLowerCase()), now);
  if (wallet.n + 1 > config.VELOCITY_CARDS_PER_DAY) return 'wallet_cards';
  if (wallet.usd + amountMicros > config.VELOCITY_USD_PER_DAY) return 'wallet_usd';
  const email = await windowOf(key('e', s.emailHash), now);
  if (email.n + 1 > config.VELOCITY_CARDS_PER_EMAIL_DAY) return 'email_cards';
  if (s.ip) {
    const ip = await windowOf(key('i', s.ip), now);
    if (ip.n + 1 > config.VELOCITY_CARDS_PER_DAY) return 'ip_cards';
  }
  return null;
}

/** Records a built order against every subject. */
export async function recordVelocity(
  s: VelocitySubject,
  orderId: string,
  amountMicros: bigint,
  now = Date.now(),
) {
  const m = `${orderId}:${amountMicros}`;
  const tx = getRedis().multi();
  for (const k of [key('w', s.buyer.toLowerCase()), key('e', s.emailHash), ...(s.ip ? [key('i', s.ip)] : [])])
    tx.zadd(k, now, m).pexpire(k, DAY_MS + 60_000);
  await tx.exec();
}
