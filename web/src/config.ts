import contracts from './config/contracts.json';

const isAddress = (s: string | undefined): s is `0x${string}` => !!s && /^0x[0-9a-fA-F]{40}$/.test(s);
const env = import.meta.env;

export const CHAIN_ID = 4663 as const;

/** The production API. VITE_API_URL overrides it (a local API in development, a staging API on a preview). */
export const DEFAULT_API_URL = 'https://api.get-kestrel.com';

/** Where link previews take the social image from: they need a full address. VITE_SITE_URL overrides it. */
export const siteUrl = (raw?: string) => (raw?.trim() || 'https://get-kestrel.com').replace(/\/+$/, '');
export const SOCIAL_CARD = `${siteUrl(env.VITE_SITE_URL)}/brand/kestrel-social.png`;

export const config = {
  apiUrl: (env.VITE_API_URL?.trim() || DEFAULT_API_URL).replace(/\/+$/, ''),
  /** Sample workspace with fictional data, kept in this browser only. Off unless VITE_DEMO=1; never set it on get-kestrel.com. */
  demo: env.VITE_DEMO === '1',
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
