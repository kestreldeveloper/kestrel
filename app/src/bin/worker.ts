import { config } from '../config';
import { closeDb } from '../db/client';
import { closeRedis } from '../lib/redis';
import { ensureSanctionsLoaded } from '../modules/fraud/sanctions';
import { closeOrdersQueue, startOrderWorker } from '../modules/orders';

// The worker role: settles orders (landed, bridged, paid, issued), reads Provider events, polls top-ups.
await ensureSanctionsLoaded();
const worker = await startOrderWorker();
process.stdout.write(`kestrel worker on chain ${config.CHAIN_ID}\n`);

let stopping = false;
async function stop(signal: string) {
  if (stopping) return;
  stopping = true;
  process.stdout.write(`worker stopping (${signal})\n`);
  await worker.close();
  await closeOrdersQueue();
  await closeDb();
  await closeRedis();
  process.exit(0);
}
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
