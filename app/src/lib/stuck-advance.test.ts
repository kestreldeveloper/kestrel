// r1b-ops-01 regression (the review PoC stuck-advance). An advance job that fails its 3 attempts (a short Postgres
// blip) keeps its fixed jobId (adv-<orderId>) in the failed set; before the fix every later enqueueAdvance for that
// order was a silent no-op, so the sweep never moved it again. Now the next sweep re-queues it.
import { afterAll, expect, test } from 'bun:test';
import { Worker } from 'bullmq';
import { enqueueAdvance, ORDERS_PREFIX, ORDERS_QUEUE, ordersQueue } from '../modules/orders/worker';
import { createRedis } from './redis';

const conn = createRedis();
let worker: Worker | undefined;
afterAll(async () => {
  await worker?.close();
  await ordersQueue().obliterate({ force: true });
  await ordersQueue().close();
  await conn.quit();
});

test('an order whose advance failed 3 times (a short DB blip) is advanced again by the next sweep', async () => {
  await ordersQueue().obliterate({ force: true });
  let dbDown = true;
  let runs = 0;
  let afterRecovery = 0;
  worker = new Worker(
    ORDERS_QUEUE,
    async () => {
      runs++;
      if (dbDown) throw new Error('connect ECONNREFUSED 127.0.0.1:5432'); // Postgres restarting
      afterRecovery++;
      return 'advanced';
    },
    { connection: conn, prefix: ORDERS_PREFIX, concurrency: 4 },
  );
  const orderId = 'ord_regress_stuck';
  await enqueueAdvance(orderId);
  // attempts 3, exponential 2 s: 0 s, 2 s, 6 s
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && (await ordersQueue().getJobState(`adv-${orderId}`)) !== 'failed')
    await Bun.sleep(200);
  expect(await ordersQueue().getJobState(`adv-${orderId}`)).toBe('failed');
  expect(runs).toBe(3);

  dbDown = false; // the blip is over; the sweep (every 10 s) re-queues every active order
  await enqueueAdvance(orderId);
  const until = Date.now() + 5_000;
  while (Date.now() < until && afterRecovery === 0) await Bun.sleep(100);
  console.log(
    `[r1b-ops-01] state=${await ordersQueue().getJobState(`adv-${orderId}`)} runs=${runs} afterRecovery=${afterRecovery}`,
  );
  expect(afterRecovery).toBe(1); // fdae6f8: 0, the job id is still held by the failed job
  // a pending advance still absorbs a duplicate (no double run)
  await worker.pause();
  await enqueueAdvance(orderId);
  await enqueueAdvance(orderId);
  expect(await ordersQueue().getJobCounts('waiting', 'prioritized')).toMatchObject({ waiting: 1 });
}, 30_000);
