import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { erc20Abi } from 'viem';
import { useAccount, useBalance, useReadContract, useSwitchChain } from 'wagmi';
import { LockCountdown, msLeft } from '../components/Countdown';
import { DecodedLines } from '../components/DecodedLines';
import { FeeTable } from '../components/FeeTable';
import { useCatalog } from '../components/ProductList';
import { TopupPanel } from '../components/TopupPanel';
import { ErrorBox, Loading, Notice } from '../components/ui';
import { WalletButton } from '../components/WalletButton';
import { CHAIN_ID, config } from '../config';
import { ApiError, api, type PayAsset, type Checkout as Quote } from '../lib/api';
import {
  type Allowed,
  amountFromWire,
  type DecodedBatch,
  DecodeRefused,
  decodeCheckoutBatch,
} from '../lib/decode';
import { describeFee, eth, ethWithUsd, parseUsd, usd, usdg } from '../lib/money';
import {
  decodeAndSend,
  decodeContract,
  paymentHashes,
  signAndSendContract,
  supportsAtomic,
  toCalls,
  walletError,
} from '../lib/pay';

const EMAIL_RE = /^[^\s@,]{1,64}@[^\s@,]+\.[^\s@,]{2,}$/;

type Phase = 'form' | 'quoting' | 'review' | 'signing';

// amounts parse strictly (SDK-01, L-5): anything but a canonical decimal string is a refusal, never a guess
function shownTotalOf(q: Quote): { unit: PayAsset; total: bigint } {
  const unit: PayAsset = q.pay?.asset ?? 'USDG';
  if (unit !== 'USDG' && unit !== 'ETH') throw new DecodeRefused('unknown payment asset');
  if (unit === 'ETH') return { unit, total: amountFromWire(q.pay?.amount, 'the total shown') };
  const fromFees = amountFromWire(q.fees.totalMicros, 'the total shown');
  // the smaller of the two USDG figures is the one the buyer sees as the most they pay
  const fromPay = q.pay ? amountFromWire(q.pay.amount, 'the total shown') : fromFees;
  // biome-ignore lint/complexity/useMathMinMax: bigint, Math.min does not take bigints
  return { unit, total: fromPay < fromFees ? fromPay : fromFees };
}

// SDK-02: the deposit must pay the Relay order named in the quote this page asked for (the decode refuses without it).
// The quote itself is the API's word; SECURITY.md lists that trust.
const allowedFor = (buyer: string, q: Quote): Allowed => ({
  buyer,
  usdg: config.usdg,
  depositories: config.relayDepositories,
  feeSafe: config.feeSafe ?? '',
  checkout: config.checkout,
  ...(q.depositId !== undefined ? { depositId: q.depositId } : {}),
});

export function Checkout() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const catalog = useCatalog();
  const { address, chainId, isConnected } = useAccount();
  const { switchChain } = useSwitchChain();

  const [productId, setProductId] = useState(params.get('product') ?? '');
  const [amount, setAmount] = useState('50');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [payWith, setPayWith] = useState<PayAsset>('USDG');
  const [touched, setTouched] = useState(false);

  const [phase, setPhase] = useState<Phase>('form');
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteError, setQuoteError] = useState<Error | null>(null);
  const [step, setStep] = useState('');
  const [payError, setPayError] = useState<string | null>(null);
  const [requoted, setRequoted] = useState(false);
  const requoteFor = useRef<string | null>(null);

  const products = catalog.state === 'ready' ? catalog.data.products : [];
  const payOptions: PayAsset[] = catalog.state === 'ready' ? (catalog.data.payWith ?? ['USDG']) : ['USDG'];
  const product = products.find((p) => p.id === productId);

  useEffect(() => {
    if (!productId && products.length > 0) setProductId(products[0]?.id ?? '');
  }, [products, productId]);

  const amountMicros = parseUsd(amount);
  const formErrors = useMemo(() => {
    const e: Record<string, string> = {};
    if (!product) e.product = 'Pick a card.';
    if (amountMicros === null) e.amount = 'Enter an amount in USD, up to 2 decimals.';
    else if (
      product &&
      (amountMicros < BigInt(product.minUsdMicros) || amountMicros > BigInt(product.maxUsdMicros))
    )
      e.amount = `This card takes ${usd(product.minUsdMicros)} to ${usd(product.maxUsdMicros)}.`;
    if (!EMAIL_RE.test(email.trim())) e.email = 'Enter the email the card should be sent to.';
    if (name.trim().length < 2) e.name = 'The network requires a cardholder name.';
    return e;
  }, [product, amountMicros, email, name]);

  const usdgBal = useReadContract({
    address: config.usdg,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: address ? [address] : undefined,
    chainId: CHAIN_ID,
    query: { enabled: !!address, refetchInterval: 15_000 },
  });
  const ethBal = useBalance({
    address,
    chainId: CHAIN_ID,
    query: { enabled: !!address, refetchInterval: 15_000 },
  });

  const getQuote = useCallback(async () => {
    if (!address) return;
    setPhase('quoting');
    setQuoteError(null);
    setPayError(null);
    try {
      const q = await api.quote({
        buyer: address,
        productId,
        amountUsd: amount.trim(),
        recipientEmail: email.trim(),
        cardholderName: name.trim(),
        payWith,
      });
      setQuote(q);
      setPhase('review');
    } catch (e) {
      setQuote(null);
      setQuoteError(e as Error);
      setPhase('form');
    }
  }, [address, productId, amount, email, name, payWith]);

  // Wallets that batch atomically sign the 3-call batch; others use the KestrelCheckout path when the quote offers it
  // (one permit signature, one transaction). Unknown until the wallet answers: the batch decode is shown meanwhile.
  const [atomic, setAtomic] = useState<boolean | null>(null);
  useEffect(() => {
    setAtomic(null);
    if (!address) return;
    let live = true;
    void supportsAtomic(address, CHAIN_ID).then((a) => {
      if (live) setAtomic(a);
    });
    return () => {
      live = false;
    };
  }, [address]);
  const contractPath = !!quote?.contract && !!config.checkout && atomic === false;

  // decode before sign: run on the exact calls the API returned, for the wallet that is connected now
  const decode = useMemo((): { ok: DecodedBatch } | { refused: string } | null => {
    if (!quote || !address) return null;
    try {
      const { unit, total } = shownTotalOf(quote);
      if (contractPath && quote.contract) {
        // contract mode checks the order's Relay id against the quote's deposit id; refuse a quote without one
        if (quote.depositId === undefined)
          throw new DecodeRefused('no deposit id to check the deposit against');
        return { ok: decodeContract(quote.contract, allowedFor(address, quote), total).decoded };
      }
      return { ok: decodeCheckoutBatch(toCalls(quote.calls), allowedFor(address, quote), total, unit) };
    } catch (e) {
      return {
        refused:
          e instanceof DecodeRefused
            ? e.message
            : 'Will not ask for a signature: the payment could not be read.',
      };
    }
  }, [quote, address, contractPath]);

  // re-quote once when the 15-minute lock ends while the buyer is still reviewing
  useEffect(() => {
    if (!quote || phase !== 'review') return;
    const left = msLeft(quote.lockedUntil, Date.now());
    const t = setTimeout(() => {
      if (requoteFor.current === quote.orderId) return;
      requoteFor.current = quote.orderId;
      setRequoted(true);
      void getQuote();
    }, left + 250);
    return () => clearTimeout(t);
  }, [quote, phase, getQuote]);

  // a quote belongs to one wallet; a different wallet must quote again
  const quotedFor = useRef(address);
  useEffect(() => {
    if (quotedFor.current === address) return;
    quotedFor.current = address;
    setQuote(null);
    setPhase((p) => (p === 'review' ? 'form' : p));
  }, [address]);

  async function pay() {
    if (!quote || !address || !decode || !('ok' in decode)) return;
    const { unit, total } = shownTotalOf(quote);
    setPayError(null);
    setPhase('signing');
    try {
      const stillValid = () => msLeft(quote.lockedUntil, Date.now()) > 0;
      const res =
        contractPath && quote.contract
          ? await signAndSendContract({
              account: address,
              chainId: CHAIN_ID,
              contract: quote.contract,
              allowed: allowedFor(address, quote),
              shownTotal: total,
              stillValid,
              onStep: setStep,
            })
          : await decodeAndSend({
              account: address,
              chainId: CHAIN_ID,
              calls: quote.calls,
              allowed: allowedFor(address, quote),
              shownTotal: total,
              unit,
              stillValid,
              onStep: setStep,
            });
      const sentHashes = paymentHashes(decode.ok, res);
      let note = '';
      if (sentHashes.length > 0) {
        setStep('Recording the payment');
        try {
          await api.submitted(quote.orderId, sentHashes);
        } catch (e) {
          note = e instanceof ApiError && e.status === 404 ? 'unrecorded' : 'failed';
        }
      }
      const qs = new URLSearchParams({ tx: res.hashes.join(',') });
      if (note) qs.set('note', note);
      navigate(`/order/${encodeURIComponent(quote.orderId)}?${qs}`);
    } catch (e) {
      setPayError(e instanceof DecodeRefused ? e.message : walletError(e));
      setPhase('review');
    } finally {
      setStep('');
    }
  }

  const wrongChain = isConnected && chainId !== CHAIN_ID;
  const canQuote = Object.keys(formErrors).length === 0 && isConnected && !wrongChain && phase === 'form';
  const show = (k: string) => touched && formErrors[k];

  if (catalog.state === 'loading') return <Loading label="Loading the card catalogue" />;
  if (catalog.state === 'error')
    return (
      <div className="page">
        <h1>Buy a card</h1>
        <ErrorBox error={catalog.error} retry={catalog.reload} />
      </div>
    );
  if (products.length === 0)
    return (
      <div className="page">
        <h1>Buy a card</h1>
        <p className="muted">
          No cards are on offer right now. The catalogue follows the Provider; check back later.
        </p>
      </div>
    );

  const locked = phase === 'review' || phase === 'signing' || phase === 'quoting';
  // the decode already refused a quote whose amounts do not parse; the balance hint must not throw on one
  const shown = (() => {
    try {
      return quote ? shownTotalOf(quote) : null;
    } catch {
      return null;
    }
  })();
  const unit = shown?.unit ?? quote?.pay?.asset ?? payWith;
  const balance =
    unit === 'ETH'
      ? ethBal.data
        ? eth(ethBal.data.value)
        : undefined
      : usdgBal.data !== undefined
        ? usdg(usdgBal.data)
        : undefined;
  const short =
    shown &&
    (unit === 'ETH'
      ? ethBal.data !== undefined && ethBal.data.value < shown.total
      : usdgBal.data !== undefined && usdgBal.data < shown.total);

  return (
    <div className="page checkout">
      <div className="page-head">
        <h1>Buy a card</h1>
        <p className="muted">
          One card, delivered to one email by the Provider. Every fee is shown before you sign, and the site
          decodes the payment before your wallet is asked for anything.
        </p>
      </div>

      <div className="checkout-grid">
        <form
          className="panel form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (canQuote) void getQuote();
          }}
        >
          <fieldset disabled={locked}>
            <legend>Card</legend>
            <label>
              <span>Card</span>
              <select value={productId} onChange={(e) => setProductId(e.target.value)}>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.network} · {p.region}
                  </option>
                ))}
              </select>
              {show('product') && <span className="field-error">{formErrors.product}</span>}
            </label>
            {product && (
              <ul className="terms small">
                <li>
                  Amount {usd(product.minUsdMicros)} to {usd(product.maxUsdMicros)}
                </li>
                <li>Provider fee {describeFee(product.feeBps, product.feeFlatMicros)}</li>
                <li>Expires {product.expiryMonths} months after issue</li>
                <li>Apple Pay: {product.applePay ? 'yes' : 'no'}</li>
                <li>Card terms (limits, regions, prohibited uses such as ATM or cash) are the Provider's.</li>
              </ul>
            )}
            <label>
              <span>Amount (USD)</span>
              <input
                inputMode="decimal"
                autoComplete="off"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                aria-invalid={!!show('amount')}
              />
              {show('amount') && <span className="field-error">{formErrors.amount}</span>}
            </label>
          </fieldset>
          <fieldset disabled={locked}>
            <legend>Recipient</legend>
            <label>
              <span>Recipient email</span>
              <input
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                aria-invalid={!!show('email')}
              />
              {show('email') && <span className="field-error">{formErrors.email}</span>}
            </label>
            <label>
              <span>Cardholder name</span>
              <input
                autoComplete="name"
                value={name}
                maxLength={80}
                onChange={(e) => setName(e.target.value)}
                aria-invalid={!!show('name')}
              />
              {show('name') && <span className="field-error">{formErrors.name}</span>}
            </label>
          </fieldset>
          <fieldset disabled={locked}>
            <legend>Pay with</legend>
            <div className="radio-row">
              {payOptions.map((a) => (
                <label key={a} className="radio">
                  <input type="radio" name="payWith" checked={payWith === a} onChange={() => setPayWith(a)} />
                  <span>{a} on Robinhood Chain</span>
                </label>
              ))}
            </div>
            {payWith === 'ETH' && (
              <p className="small muted">
                The ETH amount is locked for 15 minutes once quoted. The USD figure next to it is an estimate.
              </p>
            )}
          </fieldset>

          {!isConnected && (
            <div className="connect-row">
              <p className="small muted">Connect the wallet that will pay.</p>
              <WalletButton />
            </div>
          )}
          {wrongChain && (
            <Notice tone="warn">
              Your wallet is on another chain.{' '}
              <button type="button" className="link" onClick={() => switchChain({ chainId: CHAIN_ID })}>
                Switch to Robinhood Chain
              </button>
            </Notice>
          )}
          {isConnected && balance && (
            <p className="small muted">
              Wallet balance on Robinhood Chain: <span className="mono">{balance}</span>
            </p>
          )}
          {quoteError && <ErrorBox error={quoteError} />}
          {phase === 'form' && (
            <button type="submit" className="btn btn-block" disabled={!isConnected || wrongChain}>
              Get a quote
            </button>
          )}
          {phase === 'quoting' && <Loading label="Building your quote" />}
          {phase === 'review' && (
            <button
              type="button"
              className="btn btn-quiet btn-block"
              onClick={() => {
                setQuote(null);
                setPhase('form');
              }}
            >
              Change details
            </button>
          )}
        </form>

        <aside className="panel review" aria-live="polite">
          {!quote && (
            <>
              <h2>Your quote</h2>
              <p className="muted">
                Fill in the card and recipient, connect a wallet on Robinhood Chain, and get a quote. You will
                see the card amount, Provider fee, bridge fee, Kestrel fee and total before anything is
                signed.
              </p>
            </>
          )}
          {quote && (
            <>
              <h2>Your quote</h2>
              {requoted && phase === 'review' && (
                <Notice>
                  The previous price lock ended, so this is a new quote. Check the figures again.
                </Notice>
              )}
              <LockCountdown until={quote.lockedUntil} asset={unit} />
              <FeeTable fees={quote.fees} caption="Fees in USD" />
              {quote.pay && (
                <p className="pay-line">
                  You pay{' '}
                  <strong className="mono">
                    {quote.pay.asset === 'ETH'
                      ? ethWithUsd(quote.pay.amount, quote.ethUsdPrice8)
                      : usdg(quote.pay.amount)}
                  </strong>
                </p>
              )}
              {unit === 'ETH' && (
                <p className="small muted">
                  Fees above are USD estimates at the locked ETH price. The ETH amount is what your wallet
                  sends, and it is locked for 15 minutes.
                </p>
              )}
              {decode && 'ok' in decode && <DecodedLines decoded={decode.ok} unit={unit} />}
              {decode && 'ok' in decode && contractPath && (
                <p className="small muted">
                  Your wallet signs one USDG permit for exactly this amount, then sends one transaction to the
                  Kestrel checkout contract, which pays the Relay deposit and the fee in that same
                  transaction.
                </p>
              )}
              {decode && 'refused' in decode && (
                <Notice tone="error">
                  <strong>{decode.refused}.</strong> The payment returned by the server does not match what
                  this site expects, so your wallet will not be asked to sign it.
                  {!config.feeSafe && ' This site has no fee Safe address configured.'}
                </Notice>
              )}
              {short && (
                <Notice tone="warn">
                  Your wallet holds less {unit} on Robinhood Chain than this total. Top up first (below) or
                  pay with the other asset.
                </Notice>
              )}
              {payError && <Notice tone="error">{payError}</Notice>}
              {step && <p className="step">{step}…</p>}
              <button
                type="button"
                className="btn btn-block"
                disabled={!decode || !('ok' in decode) || phase !== 'review' || wrongChain}
                onClick={() => void pay()}
              >
                {phase === 'signing' ? 'Waiting for your wallet…' : 'Pay and sign'}
              </button>
              <p className="small muted">
                Payments settle on Robinhood Chain and are final; refunds are issued in USDG on Robinhood
                Chain, to the paying wallet, only for unfulfilled orders. Order{' '}
                <span className="mono">{quote.orderId}</span>.
              </p>
            </>
          )}
        </aside>
      </div>

      <TopupPanel sources={catalog.data.topupSources ?? []} />

      <p className="small muted">
        Already paid? <Link to="/order">Look up your order</Link>.
      </p>
    </div>
  );
}
