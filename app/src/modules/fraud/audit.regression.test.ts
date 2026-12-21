// Outside-audit regressions on 9cc5830 (limits): LIM-01 (project audit) / M-3 (second audit). Each test is an audit
// PoC turned around to assert the SAFE outcome, so it FAILS on 9cc5830 and passes on the fix.
//
// LIM-01: the recipient email window committed a card for 24 h when the order was BUILT, so three free anonymous
// quotes locked any email (public, org quote and payroll batch) for a day. Now it works like the wallet window: unpaid
// holds end at invoice expiry, public holds on one email are bounded per day, org routes ignore public holds, and only
// a landed payment commits the card for 24 h.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { config } from '../../config';
import { closeDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import * as ratelimit from '../../lib/ratelimit';
import { closeRedis } from '../../lib/redis';
import { closeOrdersQueue } from '../orders/worker';
import * as velocity from './velocity';
import {
  batchPay,
  clearKeys,
  installStubs,
  newOrg,
  orgQuote,
  quote,
  removeStubs,
  resetState,
  wallet,
} from './velocity.testkit';

const savedVel = { ...velocity.velocitySettings };
const savedRl = { ...ratelimit.rateLimitSettings };
beforeAll(() => runMigrations(config.DATABASE_URL));
beforeEach(async () => {
  installStubs();
  await resetState();
});
afterEach(() => {
  removeStubs();
  Object.assign(velocity.velocitySettings, savedVel);
  Object.assign(ratelimit.rateLimitSettings, savedRl);
});
afterAll(async () => {
  await closeOrdersQueue();
  await closeRedis();
  await closeDb();
});

test('project audit PoC turned around: three unpaid stranger quotes do not stop the org quote or the payroll batch', async () => {
  const VICTIM = 'alice@acme.example';
  const n = config.VELOCITY_CARDS_PER_EMAIL_DAY;
  const attack: number[] = [];
  for (let i = 0; i < n; i++)
    attack.push(
      (await quote({ buyer: wallet(90_000 + i), email: VICTIM, ip: `203.0.113.${10 + i}` })).status,
    );
  expect(attack.every((s) => s === 201)).toBe(true);
  const org = await newOrg('Acme', { ip: '198.51.100.7' });
  const q = await orgQuote(org, { buyer: wallet(1), email: VICTIM, ip: '198.51.100.7' });
  expect(q.status).toBe(201);
  const b = await batchPay(org, {
    buyer: wallet(2),
    emails: ['bob@acme.example', 'carol@acme.example', VICTIM, 'dave@acme.example'],
    ip: '198.51.100.7',
  });
  expect(b.status).toBe(200);
  const ok = await orgQuote(org, { buyer: wallet(3), email: 'erin@acme.example', ip: '198.51.100.7' });
  expect(ok.status).toBe(201);
});

test('second audit PoC turned around: after the stranger invoices expire, retail, +tag, org quote and batch all pass', async () => {
  const VICTIM = 'cfo@victim.example';
  const t0 = Date.now();
  let clock = t0;
  velocity.velocitySettings.now = () => clock;
  const atk = [];
  for (let i = 0; i < config.VELOCITY_CARDS_PER_EMAIL_DAY; i++)
    atk.push((await quote({ buyer: wallet(1000 + i), email: VICTIM, ip: '203.0.113.66' })).status);
  expect(atk).toEqual([201, 201, 201]);
  await clearKeys('rl:*');
  clock = t0 + 2 * 3_600_000;
  const retail = await quote({ buyer: wallet(5), email: VICTIM, ip: '198.51.100.5' });
  const plusTag = await quote({ buyer: wallet(6), email: 'cfo+cards@victim.example', ip: '198.51.100.6' });
  const org = await newOrg('Victim Corp');
  const single = await orgQuote(org, { buyer: wallet(7), email: VICTIM, ip: '198.51.100.7' });
  const batch = await batchPay(org, { buyer: wallet(8), emails: [VICTIM], ip: '198.51.100.8' });
  expect(retail.status).toBe(201);
  expect(plusTag.status).toBe(201);
  expect(single.status).toBe(201);
  expect(batch.status).toBe(200);
});

test('only PAID cards commit the email for 24 h: three landed payments still close the email to everyone', async () => {
  const VICTIM = 'paid@victim.example';
  const t0 = Date.now();
  let clock = t0;
  velocity.velocitySettings.now = () => clock;
  for (let i = 0; i < config.VELOCITY_CARDS_PER_EMAIL_DAY; i++) {
    const buyer = wallet(2000 + i);
    const r = await quote({ buyer, email: VICTIM, ip: `203.0.113.${40 + i}` });
    expect(r.status).toBe(201);
    expect(
      await velocity.countPaidCard({ orderId: r.body.orderId as string, buyer, micros: 20_000_000n }),
    ).toBe('counted');
  }
  await clearKeys('rl:*');
  clock = t0 + 2 * 3_600_000; // invoices long expired; the paid cards still count
  expect((await quote({ buyer: wallet(9), email: VICTIM, ip: '198.51.100.9' })).status).toBe(429);
  const org = await newOrg('Payer Corp');
  expect((await orgQuote(org, { buyer: wallet(10), email: VICTIM, ip: '198.51.100.10' })).status).toBe(429);
  expect(await velocity.emailCardsToday(VICTIM, org.orgId)).toBe(3);
  clock = t0 + 25 * 3_600_000; // a day after the payments
  await clearKeys('rl:*');
  expect((await quote({ buyer: wallet(11), email: VICTIM, ip: '198.51.100.11' })).status).toBe(201);
});

test('public holds on one email are bounded per day: past the budget a stranger quote holds nothing', async () => {
  const VICTIM = 'budget@victim.example';
  velocity.velocitySettings.limits = () => ({ ...savedVel.limits(), emailHoldBudgetMin: 0 });
  for (let i = 0; i < config.VELOCITY_CARDS_PER_EMAIL_DAY + 2; i++)
    expect((await quote({ buyer: wallet(3000 + i), email: VICTIM, ip: `203.0.113.${80 + i}` })).status).toBe(
      201,
    );
  // nothing paid, budget spent: the email is free for the victim at once
  expect(await velocity.emailCardsToday(VICTIM)).toBe(0);
  expect((await quote({ buyer: wallet(12), email: VICTIM, ip: '198.51.100.12' })).status).toBe(201);
});
