import { config } from '../config';
import { closeDb } from '../db/client';
import { alertOnExhaustedJobs, startHeartbeat } from '../lib/liveness';
import { closeRedis } from '../lib/redis';
import { GEOIP_CHECK_EVERY_MS, geoipPass } from '../modules/fraud/geoip-check';
import { ensureSanctionsLoaded, startSanctionsRefresh } from '../modules/fraud/sanctions';
import { closeOrdersQueue, startOrderWorker } from '../modules/orders';
import { startAnchorLoop } from '../modules/receipts/worker';

// The worker role: settles orders (landed, bridged, paid, issued) and reads Provider events on the money queue,
// delivers webhooks on the webhooks queue, polls top-ups on the topups queue, refreshes
// the OFAC list daily, anchors each finished hour's receipt root on ReceiptAnchor (receipts/anchor.ts), and writes a
// heartbeat file that kestrel-watch reads.
await ensureSanctionsLoaded();
// three queues with their own workers and concurrency (money, webhooks, topups); exhausted money jobs alert
const worker = await startOrderWorker();
for (const w of Object.values(worker.workers)) alertOnExhaustedJobs(w);
const stopSanctions = startSanctionsRefresh();
const stopHeartbeat = startHeartbeat(config.WORKER_HEARTBEAT_FILE);
const stopAnchor = await startAnchorLoop();
await geoipPass();
const geoipTimer = setInterval(() => void geoipPass(), GEOIP_CHECK_EVERY_MS);
process.stdout.write(`kestrel worker (${config.KESTREL_ENV}) on chain ${config.CHAIN_ID}\n`);

let stopping = false;
async function stop(signal: string) {
  if (stopping) return;
  stopping = true;
  process.stdout.write(`worker stopping (${signal})\n`);
  clearInterval(geoipTimer);
  stopSanctions();
  stopHeartbeat();
  await stopAnchor();
  await worker.close();
  await closeOrdersQueue();
  await closeDb();
  await closeRedis();
  process.exit(0);
}
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
