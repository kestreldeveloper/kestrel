import { afterAll, beforeAll, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import type { Hex } from 'viem';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { closeRedis } from '../../lib/redis';
import { verifyReceipt } from './leaf';
import { insertOrder, resetReceiptTables } from './receipts.testkit';
import { getHour, sealHour } from './store';

const H = 490_700;

beforeAll(async () => {
  await runMigrations(config.DATABASE_URL);
  await getDb().execute(sql`TRUNCATE orders RESTART IDENTITY CASCADE`);
  await resetReceiptTables();
});

afterAll(async () => {
  await closeRedis();
  await closeDb();
});

test('GET /v1/receipts/{orderId}/proof: 404 unknown or not landed, pending before the seal, a proof after', async () => {
  const app = createApp();
  const get = (id: string) =>
    app.request(`/v1/receipts/${id}/proof`, { headers: { 'x-forwarded-for': '203.0.113.9' } });
  const landed = await insertOrder({ landedAt: new Date((H * 3600 + 60) * 1000) });
  const other = await insertOrder({ landedAt: new Date((H * 3600 + 61) * 1000) });
  const built = await insertOrder({ landedAt: null });

  for (const id of [built, 'ord_00000000000000000000000000000000', 'nonsense']) {
    const r = await get(id);
    expect(r.status).toBe(404);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  }
  const pending = await get(landed);
  expect(pending.status).toBe(200);
  expect(pending.headers.get('cache-control')).toBe('no-store');
  expect(await pending.json()).toMatchObject({
    orderId: landed,
    status: 'pending',
    hour: null,
    anchored: false,
  });

  await sealHour(H, config.CHAIN_ID);
  const r = await get(landed);
  const p = (await r.json()) as {
    status: string;
    hour: number;
    root: Hex;
    proof: Hex[];
    leafCount: number;
    anchored: boolean;
    anchorTx: string | null;
    receipt: Parameters<typeof verifyReceipt>[0];
  };
  expect(p.status).toBe('sealed');
  expect(p.anchored).toBe(false);
  expect(p.anchorTx).toBeNull();
  expect(p.hour).toBe(H);
  expect(p.leafCount).toBe(2);
  expect(p.receipt.chainId).toBe(config.CHAIN_ID);
  expect(p.root).toBe((await getHour(H))?.root as Hex);
  expect(verifyReceipt(p.receipt, p.proof, p.root)).toBe(true);
  // the other receipt's proof does not prove this one
  const q = (await (await get(other)).json()) as { proof: Hex[] };
  expect(verifyReceipt(p.receipt, q.proof, p.root)).toBe(false);
});
