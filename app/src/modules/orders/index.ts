import { submitTx } from './repository';
import { enqueueAdvance } from './worker';

export { advanceOrder, orderDeps, orderSettings } from './advance';
export { drainProviderEvents } from './events';
export { checkLanded } from './landed';
export { markDelivered } from './owner';
export { matchRelayRefund, settleRelayRefund, sweepRelayRefunds } from './relay-refund';
export {
  getOrder,
  recordBuiltOrder,
  recordCheckoutReceipt,
  recordOwnerDelivered,
  recordOwnerRefund,
  recordRelayRefund,
  StaleOrder,
  transition,
} from './repository';
export { IllegalTransition, TRANSITIONS } from './states';
export { getTopupStatus, pollTopups } from './topups';
export { closeOrdersQueue, enqueueAdvance, startOrderWorker } from './worker';

/**
 * What POST /v1/checkout/:id/submitted calls: records the buyer's tx hash(es) (one for USDG, two for ETH) and queues
 * the landed check.
 */
export async function onSubmitted(
  orderId: string,
  txHashes: string | string[],
  opts: { userOpHash?: string } = {},
): Promise<{ orderId: string; txHashes: string[]; duplicate: boolean }> {
  const result = await submitTx(orderId, txHashes, opts);
  await enqueueAdvance(orderId);
  return result;
}
