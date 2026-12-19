import { useMemo, useState } from 'react';
import { erc20Abi } from 'viem';
import { useAccount, useReadContract, useSwitchChain } from 'wagmi';
import { readContract } from 'wagmi/actions';
import { CHAIN_ID, config } from '../config';
import { api, type Topup, type TopupSource } from '../lib/api';
import { type DecodedBatch, DecodeRefused, decodeCheckoutBatch } from '../lib/decode';
import { formatUnitsTrim, parseUsd, usdg } from '../lib/money';
import { decodeAndSend, toCalls, walletError } from '../lib/pay';
import { explorerFor, wagmiConfig } from '../lib/wagmi';
import { DecodedLines } from './DecodedLines';
import { ErrorBox, Notice } from './ui';

const ZERO = '0x0000000000000000000000000000000000000000';

/**
 * Pay from another chain: a Relay deposit on the source chain that lands as USDG in the buyer's own wallet on Robinhood
 * Chain. The buyer then checks out with USDG as usual. Kestrel never holds the funds in between.
 */
export function TopupPanel({ sources }: { sources: TopupSource[] }) {
  const { address, chainId, isConnected } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const [open, setOpen] = useState(false);
  const [sourceId, setSourceId] = useState<number>(sources[0]?.chainId ?? 0);
  const [amount, setAmount] = useState('50');
  const [topup, setTopup] = useState<Topup | null>(null);
  const [err, setErr] = useState<Error | null>(null);
  const [busy, setBusy] = useState('');
  const [hashes, setHashes] = useState<`0x${string}`[]>([]);
  const [startBal, setStartBal] = useState<bigint | null>(null);

  const src = sources.find((s) => s.chainId === sourceId);
  const bal = useReadContract({
    address: config.usdg,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: address ? [address] : undefined,
    chainId: CHAIN_ID,
    query: { enabled: !!address && hashes.length > 0, refetchInterval: 10_000 },
  });
  const arrived = startBal !== null && bal.data !== undefined && bal.data > startBal;

  const allowed = useMemo(
    () =>
      topup && address
        ? { buyer: address, usdg: topup.token, depositories: config.relayDepositories, feeSafe: ZERO }
        : null,
    [topup, address],
  );
  const decode = useMemo((): { ok: DecodedBatch } | { refused: string } | null => {
    if (!topup || !allowed) return null;
    try {
      return { ok: decodeCheckoutBatch(toCalls(topup.calls), allowed, BigInt(topup.amountIn), 'USDG') };
    } catch (e) {
      return { refused: e instanceof DecodeRefused ? e.message : 'Will not ask for a signature.' };
    }
  }, [topup, allowed]);
  const wrongChainOnCall = topup?.calls.some((c) => c.chainId !== topup.originChainId);

  if (sources.length === 0) return null;

  async function quote() {
    if (!address || !src) return;
    if (parseUsd(amount) === null) {
      setErr(new Error('Enter an amount in USD, up to 2 decimals.'));
      return;
    }
    setErr(null);
    setBusy('Getting a bridge quote');
    setHashes([]);
    try {
      setTopup(
        await api.topupQuote({ buyer: address, originChainId: src.chainId, amountUsd: amount.trim() }),
      );
    } catch (e) {
      setTopup(null);
      setErr(e as Error);
    } finally {
      setBusy('');
    }
  }

  async function send() {
    if (!topup || !address || !allowed || !decode || !('ok' in decode) || wrongChainOnCall) return;
    setErr(null);
    try {
      setStartBal(
        await readContract(wagmiConfig, {
          address: config.usdg,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [address],
          chainId: CHAIN_ID,
        }),
      );
      if (chainId !== topup.originChainId) {
        setBusy(`Switch your wallet to ${src?.name ?? 'the source chain'}`);
        await switchChainAsync({ chainId: topup.originChainId as never });
      }
      const res = await decodeAndSend({
        account: address,
        chainId: topup.originChainId,
        calls: topup.calls,
        allowed,
        shownTotal: BigInt(topup.amountIn),
        unit: 'USDG',
        stillValid: () => true,
        onStep: setBusy,
      });
      setHashes(res.hashes);
      setBusy('Switch back to Robinhood Chain to check out');
      await switchChainAsync({ chainId: CHAIN_ID }).catch(() => undefined);
      setBusy('');
    } catch (e) {
      setErr(new Error(e instanceof DecodeRefused ? e.message : walletError(e)));
      setBusy('');
    }
  }

  const tokenUnit = topup ? { symbol: src?.symbol ?? 'tokens', decimals: topup.decimals } : 'USDG';

  return (
    <section className="panel topup" aria-labelledby="topup-h">
      <div className="topup-head">
        <div>
          <h2 id="topup-h">Pay from another chain</h2>
          <p className="muted small">
            Bridge {sources.map((s) => `${s.symbol} on ${s.name}`).join(', ')} into USDG in your own wallet on
            Robinhood Chain through Relay, then check out with USDG above. A failed bridge is refunded by
            Relay to the paying wallet.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-quiet btn-small"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
        >
          {open ? 'Close' : 'Top up'}
        </button>
      </div>
      {open && (
        <div className="topup-body">
          {!isConnected && <p className="small muted">Connect a wallet first.</p>}
          <div className="topup-form">
            <label>
              <span>From</span>
              <select
                value={sourceId}
                onChange={(e) => {
                  setSourceId(Number(e.target.value));
                  setTopup(null);
                }}
                disabled={!!busy}
              >
                {sources.map((s) => (
                  <option key={s.chainId} value={s.chainId}>
                    {s.symbol} on {s.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>USDG to receive (USD)</span>
              <input
                inputMode="decimal"
                value={amount}
                onChange={(e) => {
                  setAmount(e.target.value);
                  setTopup(null);
                }}
                disabled={!!busy}
              />
            </label>
            <button
              type="button"
              className="btn"
              disabled={!isConnected || !!busy}
              onClick={() => void quote()}
            >
              Get bridge quote
            </button>
          </div>
          {err && <ErrorBox error={err} />}
          {topup && (
            <div className="topup-quote">
              <p>
                You send{' '}
                <strong className="mono">
                  {formatUnitsTrim(topup.amountIn, topup.decimals)} {src?.symbol}
                </strong>{' '}
                on {src?.name}; <strong className="mono">{usdg(topup.usdgMicros)}</strong> arrives in your
                wallet on Robinhood Chain. The difference is Relay's bridge fee.
              </p>
              {decode && 'ok' in decode && <DecodedLines decoded={decode.ok} unit={tokenUnit} />}
              {decode && 'refused' in decode && (
                <Notice tone="error">
                  <strong>{decode.refused}.</strong> Your wallet will not be asked to sign this top-up.
                </Notice>
              )}
              {wrongChainOnCall && (
                <Notice tone="error">
                  The top-up calls name more than one chain. Your wallet will not be asked to sign.
                </Notice>
              )}
              <button
                type="button"
                className="btn"
                disabled={!decode || !('ok' in decode) || !!busy || wrongChainOnCall || hashes.length > 0}
                onClick={() => void send()}
              >
                {chainId === topup.originChainId ? 'Sign the top-up' : `Switch to ${src?.name} and sign`}
              </button>
            </div>
          )}
          {busy && <p className="step">{busy}…</p>}
          {hashes.length > 0 && topup && (
            <div className="small">
              <p>Sent on {src?.name}:</p>
              <ul className="plain">
                {hashes.map((h) => (
                  <li key={h}>
                    <a
                      className="mono addr"
                      href={`${explorerFor(topup.originChainId)}/tx/${h}`}
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      {h}
                    </a>
                  </li>
                ))}
              </ul>
              <p className="muted">
                {arrived
                  ? `USDG arrived. Balance on Robinhood Chain: ${usdg(bal.data ?? 0n)}. You can check out with USDG now.`
                  : 'Waiting for USDG to arrive on Robinhood Chain. This usually takes under a minute.'}
              </p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
