import { config } from '../config';

// Which Kestrel this process is: the live API, or the separate developer sandbox (KESTREL_ENV=sandbox, testnet and the
// mock Provider only; config.ts refuses any other mix at boot). Read by the API key format, the Provider choice, the
// sandbox routes, /health and the startup lines. No money path reads it.

export type KestrelEnv = 'live' | 'sandbox';

/** Injectable for tests. */
export const environmentSettings = { env: (): KestrelEnv => config.KESTREL_ENV };

export const isSandbox = (): boolean => environmentSettings.env() === 'sandbox';
