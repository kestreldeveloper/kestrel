import { config, SANDBOX_KEY, secrets } from '../../config';
import { isSandbox } from '../../lib/environment';
import { logger } from '../../lib/logger';
import { liveProvider } from './live';
import { mockProvider } from './mock';
import { type CardProvider, type InvoiceState, ProviderError } from './types';

export * from './types';

export { SANDBOX_KEY };

export type ProviderMode = { mode: 'mock' | 'live'; sandboxKey: boolean; writes: boolean };

/**
 * Refuses a mock or a sandbox key in production; returns what the startup log prints. Only the developer sandbox
 * (KESTREL_ENV=sandbox, which config.ts holds to testnet) runs the mock in production, and it runs nothing else.
 */
export function checkProviderMode(env: {
  nodeEnv: string;
  mode: 'mock' | 'live';
  apiKey: string;
  liveWrites: boolean;
  sandbox?: boolean;
}): ProviderMode {
  const sandboxKey = SANDBOX_KEY.test(env.apiKey);
  if (env.sandbox) {
    if (env.mode !== 'mock' || env.liveWrites)
      throw new Error('Provider: the sandbox runs the mock Provider only.');
    if (env.apiKey && !sandboxKey) throw new Error('Provider: a live key never runs in the sandbox.');
  } else if (env.nodeEnv === 'production') {
    if (env.mode === 'mock') throw new Error('Provider: the mock Provider never runs in production.');
    if (sandboxKey) throw new Error('Provider: a sandbox key never runs in production.');
    if (!env.apiKey) throw new Error('Provider: live mode needs PROVIDER_API_KEY.');
  }
  return { mode: env.mode, sandboxKey, writes: env.mode === 'live' && env.liveWrites };
}

let selected: CardProvider | null = null;

export function getProvider(): CardProvider {
  if (selected) return selected;
  const mode = checkProviderMode({
    nodeEnv: config.NODE_ENV,
    mode: config.PROVIDER_MODE,
    apiKey: secrets.PROVIDER_API_KEY,
    liveWrites: config.PROVIDER_LIVE_WRITES,
    sandbox: isSandbox(),
  });
  logger.info(
    mode,
    `card provider: ${mode.mode === 'live' ? 'izipay live' : 'mock'}${mode.sandboxKey ? ' (sandbox key)' : ''}, writes ${mode.writes ? 'ON' : 'off'}`,
  );
  selected = mode.mode === 'live' ? liveProvider : mockProvider;
  return selected;
}

/**
 * The state of the invoice an order pays, as the order path reads it: a card order's issue invoice, or (leg 'topup')
 * the card's top-up invoice, where `paid` and `credited` both mean the Provider has the payment.
 */
export async function orderInvoiceState(
  provider: Pick<CardProvider, 'invoiceState' | 'topupState'>,
  o: { leg: 'card' | 'topup'; providerInvoiceId: string },
): Promise<InvoiceState> {
  if (o.leg !== 'topup') return provider.invoiceState(o.providerInvoiceId);
  if (!provider.topupState) throw new ProviderError('not_sent', 'validation', 'NO_TOPUP_SUPPORT');
  const s = await provider.topupState(o.providerInvoiceId);
  return s === 'credited' ? 'paid' : s;
}
