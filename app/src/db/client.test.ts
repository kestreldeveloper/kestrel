// A Postgres connection that never finishes opening must not hold a query for the client's 30 s default: the query fails
// within the limit, so its job retries on a new connection.
import { afterAll, expect, test } from 'bun:test';
import { createServer, type Socket } from 'node:net';
import { sql } from 'drizzle-orm';
import { closeDb, dbSettings, getDb } from './client';

const saved = { ...dbSettings };
afterAll(async () => {
  await closeDb();
  Object.assign(dbSettings, saved);
});

test('the limit is short enough for one sweep', () => {
  expect(saved.connectTimeoutS).toBeLessThanOrEqual(5);
});

test('a connection that never opens fails its query within the limit', async () => {
  const sockets: Socket[] = [];
  const silent = createServer((s) => sockets.push(s)); // accepts, then never answers
  await new Promise<void>((done) => silent.listen(0, '127.0.0.1', done));
  const { port } = silent.address() as { port: number };
  await closeDb();
  dbSettings.url = () => `postgres://nobody@127.0.0.1:${port}/none`;
  dbSettings.connectTimeoutS = 0.5;
  const t0 = Date.now();
  await expect((async () => getDb().execute(sql`SELECT 1`))()).rejects.toThrow();
  expect(Date.now() - t0).toBeLessThan(3000);
  for (const s of sockets) s.destroy();
  silent.close();
}, 10_000);
