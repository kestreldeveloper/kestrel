import contracts from './config/contracts.json';

const isAddress = (s: string | undefined): s is `0x${string}` => !!s && /^0x[0-9a-fA-F]{40}$/.test(s);
const env = import.meta.env;

export const CHAIN_ID = 4663 as const;

export const config = {
  apiUrl: (env.VITE_API_URL ?? '').replace(/\/+$/, ''),
  wcProjectId: env.VITE_WC_PROJECT_ID?.trim() || undefined,
  docsUrl: env.VITE_DOCS_URL?.trim() || undefined,
  /** Fee treasury Safe. Undefined = every checkout is refused before the signature prompt. */
  feeSafe: isAddress(env.VITE_FEE_SAFE?.trim()) ? (env.VITE_FEE_SAFE?.trim() as `0x${string}`) : undefined,
  usdg: contracts.external.USDG as `0x${string}`,
  relayDepository: contracts.external.RelayDepository as `0x${string}`,
  /** Relay depositories a batch may call; mirrors the server's RELAY_ALLOWED_TARGETS. */
  relayDepositories: [contracts.external.RelayDepository.toLowerCase()],
  permit2: contracts.external.Permit2 as `0x${string}`,
  /** Kestrel contracts; an empty string means not deployed yet. */
  kestrel: contracts.kestrel as Record<string, string>,
  checkout: isAddress(contracts.kestrel.KestrelCheckout) ? contracts.kestrel.KestrelCheckout : undefined,
  explorer: 'https://robinhoodchain.blockscout.com',
};

export const isConfiguredAddress = isAddress;
