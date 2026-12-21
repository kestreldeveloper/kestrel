import { expect, test } from 'bun:test';
import { createApp, healthSettings } from './app';

test('GET /health answers with the chain id, the mode it runs in and the sanctions list age', async () => {
  const real = healthSettings.sanctionsAgeHours;
  healthSettings.sanctionsAgeHours = async () => 60.5;
  const res = await createApp().request('/health');
  healthSettings.sanctionsAgeHours = real;
  expect(res.status).toBe(200);
  // r1b-ops-08: the run sheet and kestrel-watch see NODE_ENV and the Provider mode, so a rehearsal env left on a
  // production box shows; kestrel-watch alerts on sanctionsAgeHours over 48
  expect(await res.json()).toEqual({
    ok: true,
    environment: 'live',
    chainId: 4663,
    version: '0.0.0',
    nodeEnv: 'test',
    providerMode: 'mock',
    providerLiveWrites: false,
    ordersClosed: false,
    sanctionsAgeHours: 60.5,
  });
});

test('GET /health shows the last anchored receipt hour and the anchor lag when anchoring is on', async () => {
  const real = healthSettings.receiptAnchor;
  healthSettings.receiptAnchor = async () => ({ lastAnchoredHour: 491_000, lagSec: 120 });
  const res = await createApp().request('/health');
  healthSettings.receiptAnchor = real;
  expect(((await res.json()) as { receiptAnchor?: unknown }).receiptAnchor).toEqual({
    lastAnchoredHour: 491_000,
    lagSec: 120,
  });
  // off (RECEIPT_ANCHOR_ADDRESS empty): no field at all
  expect(await healthSettings.receiptAnchor(Date.now(), false)).toBeNull();
});
