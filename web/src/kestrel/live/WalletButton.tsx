import { useEffect, useRef, useState } from "react";
import { useAccount, useConnect, useDisconnect, useSwitchChain } from "wagmi";
import { CHAIN_ID } from "../../config";
import { shortAddr } from "../../lib/money";

export function WalletButton() {
  const { address, chainId, isConnected } = useAccount();
  const { connectors, connect, isPending, error } = useConnect();
  const { disconnect } = useDisconnect();
  const { switchChain, isPending: switching } = useSwitchChain();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  if (isConnected && address) {
    if (chainId !== CHAIN_ID)
      return (
        <button
          type="button"
          className="k-button"
          disabled={switching}
          onClick={() => switchChain({ chainId: CHAIN_ID })}
        >
          {switching ? "Switching…" : "Switch to Robinhood Chain"}
        </button>
      );
    return (
      <div className="wallet" ref={ref}>
        <button type="button" className="k-button subtle mono" onClick={() => setOpen((o) => !o)}>
          {shortAddr(address)}
        </button>
        {open && (
          <div className="menu" role="menu">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                disconnect();
                setOpen(false);
              }}
            >
              Disconnect
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="wallet" ref={ref}>
      <button
        type="button"
        className="k-button"
        onClick={() => setOpen((o) => !o)}
        disabled={isPending}
      >
        {isPending ? "Connecting…" : "Connect wallet"}
      </button>
      {open && (
        <div className="menu" role="menu">
          {connectors.length === 0 && (
            <p className="small muted">No wallet found in this browser.</p>
          )}
          {connectors.map((c) => (
            <button
              type="button"
              role="menuitem"
              key={c.uid}
              onClick={() => {
                connect({ connector: c, chainId: CHAIN_ID });
                setOpen(false);
              }}
            >
              {c.name === "Injected" ? "Browser wallet" : c.name}
            </button>
          ))}
        </div>
      )}
      {error && !open && <span className="sr-only">{error.message}</span>}
    </div>
  );
}
