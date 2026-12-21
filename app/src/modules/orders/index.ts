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
 * What POST /v1/checkout/:id/submitted calls: stores the reported tx hash(es) as hints (security review r1b-money-02)
 * and queues a look. Any well-formed post is accepted; it never blocks a later one and never decides the outcome.
 */
export async function onSubmitted(
  orderId: string,
  txHashes: string | string[],
  opts: { userOpHash?: string; source?: string } = {},
): Promise<{ orderId: string; txHashes: string[]; duplicate: boolean; stored: boolean }> {
  const result = await submitTx(orderId, txHashes, opts);
  if (result.stored) await enqueueAdvance(orderId);
  return result;
}
