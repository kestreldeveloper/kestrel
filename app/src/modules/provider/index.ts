import { config, secrets } from '../../config';
import { logger } from '../../lib/logger';
import { liveProvider } from './live';
import { mockProvider } from './mock';
import { type CardProvider, type InvoiceState, ProviderError } from './types';

export * from './types';

/** Sandbox and test keys by prefix (spec section 2): they never run in production. */
export const SANDBOX_KEY = /^(sk_test_|test_|sandbox_|mock_|[a-z]+_test_)/i;

export type ProviderMode = { mode: 'mock' | 'live'; sandboxKey: boolean; writes: boolean };

/** Refuses to boot a mock or a sandbox key in production; returns what the startup log prints. */
export function checkProviderMode(env: {
  nodeEnv: string;
  mode: 'mock' | 'live';
  apiKey: string;
  liveWrites: boolean;
  /** Active izipay cardholder emails (IZIPAY_CARDHOLDER_EMAILS). */
  activeEmails?: number;
}): ProviderMode {
  const sandboxKey = SANDBOX_KEY.test(env.apiKey);
  if (env.nodeEnv === 'production') {
    if (env.mode === 'mock') throw new Error('Provider: the mock Provider never runs in production.');
    if (sandboxKey) throw new Error('Provider: a sandbox key never runs in production.');
    if (!env.apiKey) throw new Error('Provider: live mode needs PROVIDER_API_KEY.');
    // izipay requires a cardholder email on every card: with none active, no card could ever be issued
    if (env.mode === 'live' && env.activeEmails === 0)
      throw new Error('Provider: live mode needs an active IZIPAY_CARDHOLDER_EMAILS entry.');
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
    activeEmails: config.IZIPAY_CARDHOLDER_EMAILS.filter((e) => e.active).length,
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
