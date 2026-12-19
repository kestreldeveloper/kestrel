import { type Chain, defineChain } from 'viem';

export class UnknownChain extends Error {
  constructor(public readonly chainId: number) {
    super(`unknown chain id ${chainId}`);
    this.name = 'UnknownChain';
  }
}

const MULTICALL3 = { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } as const;
const ETH = { name: 'Ether', symbol: 'ETH', decimals: 18 } as const;

/** Robinhood Chain mainnet (Arbitrum Orbit L2, gas in ETH). Checked with verify.sh mainnet, 2026-12-19. */
export const ROBINHOOD: Chain = defineChain({
  id: 4663,
  name: 'Robinhood Chain',
  nativeCurrency: ETH,
  rpcUrls: { default: { http: ['https://rpc.mainnet.chain.robinhood.com'] } },
  contracts: { multicall3: MULTICALL3 },
});

export const ROBINHOOD_TESTNET: Chain = defineChain({
  id: 46630,
  name: 'Robinhood Chain Testnet',
  nativeCurrency: ETH,
  rpcUrls: { default: { http: ['https://rpc.testnet.chain.robinhood.com'] } },
  contracts: { multicall3: MULTICALL3 },
  testnet: true,
});

/** Chain id of a local anvil fork of either chain above. */
export const LOCAL_FORK_CHAIN_ID = 31337;

export const ANVIL: Chain = defineChain({
  id: LOCAL_FORK_CHAIN_ID,
  name: 'Local fork',
  nativeCurrency: ETH,
  rpcUrls: { default: { http: ['http://127.0.0.1:8545'] } },
  contracts: { multicall3: MULTICALL3 },
});

const BY_ID = new Map<number, Chain>([ROBINHOOD, ROBINHOOD_TESTNET, ANVIL].map((c) => [c.id, c]));

/** The chain with this id; throws UnknownChain for anything but the three above. */
export function chainById(id: number): Chain {
  const chain = BY_ID.get(id);
  if (!chain) throw new UnknownChain(id);
  return chain;
}
