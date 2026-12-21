// Audit LIM-03 (fe39822 review): the Provider public lane was one global window, so one client could spend all of it
// and every other client's quote was refused for the rest of the minute. Now each client network (app.ts runs every
// /v1 request as its hashed network) has its own share of the public lane. Failed on 696872a: client A's flood took
// the whole public lane and client B got nothing (runAsClient did not exist; the probe below runs without it).
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { httpSettings, providerRequest } from '../modules/provider/http';
import { ProviderError } from '../modules/provider/types';
import { closeRedis, getRedis } from './redis';
import * as upstream from './upstream';

// biome-ignore lint/suspicious/noExplicitAny: runAsClient only exists after the fix
const U = upstream as unknown as Record<string, any>;
const asClient = <T>(client: string, fn: () => Promise<T>): Promise<T> =>
  typeof U.runAsClient === 'function' ? U.runAsClient(client, fn) : fn();

const real = { ...httpSettings };

beforeEach(async () => {
  const r = getRedis();
  const keys = await r.keys('provider:*');
  if (keys.length) await r.del(...keys);
  Object.assign(httpSettings, real);
  httpSettings.fetch = async () =>
    new Response(JSON.stringify({ success: true, data: { ok: 1 } }), { status: 200 });
  httpSettings.apiKey = () => 'sk_live_lim03';
  httpSettings.apiSecret = () => 'secret_lim03';
  httpSettings.baseUrl = () => 'https://provider.example';
  httpSettings.ratePerMin = () => 24;
});

afterAll(async () => {
  Object.assign(httpSettings, real);
  await closeRedis();
});

async function flood(client: string, n: number): Promise<{ sent: number; refused: number }> {
  let sent = 0;
  let refused = 0;
  for (let i = 0; i < n; i++) {
    try {
      await asClient(client, () => providerRequest('POST', `/quote/${client}/${i}`, '{}'));
      sent++;
    } catch (e) {
      if (e instanceof ProviderError && e.outcome === 'not_sent') refused++;
      else throw e;
    }
  }
  return { sent, refused };
}

describe('LIM-03: the Provider public lane is shared per client', () => {
  test('one client flooding quotes leaves the public lane open to another client', async () => {
    const a = await flood('net-a', 40);
    const b = await flood('net-b', 3);
    // public ceiling 24 - 8 reserve - 2 expiry floor = 14; one client may use 25% of it (3)
    expect(a.sent).toBe(3);
    expect(b.sent).toBe(3);
  });

  test('the window carries the client share; jobs (no client) keep the lane ceiling only', () => {
    const b = { perMin: 24, fulfilReserve: 8, laneFloors: { expiry: 2 }, publicClientPct: 25 };
    expect(upstream.laneWindows('provider', 'public', b, 'net-a')).toEqual([
      { key: 'provider:budget', cap: 14 },
      { key: 'provider:budget:public:client:net-a', cap: 3 },
    ]);
    expect(upstream.laneWindows('provider', 'public', b, null)).toEqual([
      { key: 'provider:budget', cap: 14 },
    ]);
    expect(upstream.laneWindows('provider', 'fulfil', b, 'net-a')).toEqual([
      { key: 'provider:budget', cap: 24 },
    ]);
  });
});
