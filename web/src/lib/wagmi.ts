import { arbitrum, base, bsc, mainnet, robinhood } from 'viem/chains';
import { createConfig, http } from 'wagmi';
import { injected, walletConnect } from 'wagmi/connectors';
import { config } from '../config';

export const chain = robinhood;
/** Robinhood Chain first; the others are only top-up sources (Relay origins). */
export const chains = [robinhood, base, arbitrum, mainnet, bsc] as const;

export const wagmiConfig = createConfig({
  chains,
  transports: {
    [robinhood.id]: http(),
    [base.id]: http(),
    [arbitrum.id]: http(),
    [mainnet.id]: http(),
    [bsc.id]: http(),
  },
  connectors: [
    injected({ shimDisconnect: true }),
    ...(config.wcProjectId
      ? [
          walletConnect({
            projectId: config.wcProjectId,
            showQrModal: true,
            metadata: {
              name: 'Kestrel',
              description: 'Prepaid cards paid in crypto on Robinhood Chain',
              url: typeof window === 'undefined' ? 'https://localhost' : window.location.origin,
              icons: [],
            },
          }),
        ]
      : []),
  ],
});

export function explorerFor(chainId: number): string {
  const c = chains.find((x) => x.id === chainId);
  return c?.blockExplorers?.default.url ?? config.explorer;
}

declare module 'wagmi' {
  interface Register {
    config: typeof wagmiConfig;
  }
}
