import type { ReactNode } from "react";
import { WagmiProvider } from "wagmi";
import { wagmiConfig } from "../../lib/wagmi";

/** Wallet state for the pages that sign: checkout, order, status, and the signed-in workspace. */
export function WalletProviders({ children }: { children: ReactNode }) {
  return <WagmiProvider config={wagmiConfig}>{children}</WagmiProvider>;
}
