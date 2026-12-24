import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "./nav";
import { erc20Abi } from "viem";
import { useAccount, useBalance, useReadContract, useSwitchChain } from "wagmi";
import { AmountChips, CardPicker, CardTerms, EstimateTable } from "./BuyParts";
import { CardArt } from "./CardArt";
import { LockCountdown, msLeft } from "./Countdown";
import { DecodedLines } from "./DecodedLines";
import { FeeTable } from "./FeeTable";
import { useCatalog } from "./ProductList";
import { TopupPanel } from "./TopupPanel";
import { ErrorBox, Loading, Notice } from "./ui";
import { settledNotices, takenNotice, UnfinishedOrder } from "./Unfinished";
import { WalletButton } from "./WalletButton";
import { CHAIN_ID, config } from "../../config";
import { chosenOrg, orgApi, sessionToken } from "../../lib/account";
import { ApiError, api, type PayAsset, type Checkout as Quote } from "../../lib/api";
import {
  type Allowed,
  amountFromWire,
  type DecodedBatch,
  DecodeRefused,
  decodeCheckoutBatch,
} from "../../lib/decode";
import { eth, ethWithUsd, holdsLess, parseUsd, usd, usdg } from "../../lib/money";
import {
  NO_FEE_SAFE,
  checkPayment,
  decodeAndSend,
  decodeContract,
  paymentHashes,
  signAndSendContract,
  supportsAtomic,
  toCalls,
  walletError,
} from "../../lib/pay";
import { atLockEnd } from "../../lib/requote";
import { blocking, useArrived, useStartedPayments } from "../../lib/unfinished";

const EMAIL_RE = /^[^\s@,]{1,64}@[^\s@,]+\.[^\s@,]{2,}$/;

/** The amount the form starts with, in USD. */
const AMOUNT = "50";

type Phase = "form" | "quoting" | "review" | "signing";

// amounts parse strictly (SDK-01, L-5): anything but a canonical decimal string is a refusal, never a guess
function shownTotalOf(q: Quote): { unit: PayAsset; total: bigint } {
  const unit: PayAsset = q.pay?.asset ?? "USDG";
  if (unit !== "USDG" && unit !== "ETH") throw new DecodeRefused("unknown payment asset");
  if (unit === "ETH") return { unit, total: amountFromWire(q.pay?.amount, "the total shown") };
  const fromFees = amountFromWire(q.fees.totalMicros, "the total shown");
  // the smaller of the two USDG figures is the one the buyer sees as the most they pay
  const fromPay = q.pay ? amountFromWire(q.pay.amount, "the total shown") : fromFees;
  // biome-ignore lint/complexity/useMathMinMax: bigint, Math.min does not take bigints
  return { unit, total: fromPay < fromFees ? fromPay : fromFees };
}

// SDK-02: the deposit must pay the Relay order named in the quote this page asked for (the decode refuses without it).
// The quote itself is the API's word; SECURITY.md lists that trust.
const allowedFor = (buyer: string, q: Quote): Allowed => ({
  buyer,
  usdg: config.usdg,
  depositories: config.relayDepositories,
  feeSafe: config.feeSafe ?? "",
  checkout: config.checkout,
  ...(q.depositId !== undefined ? { depositId: q.depositId } : {}),
});

export function Checkout() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const catalog = useCatalog();
  const { address, chainId, isConnected } = useAccount();
  const { switchChain } = useSwitchChain();

  const [productId, setProductId] = useState(params.get("product") ?? "");
  const [amount, setAmount] = useState(AMOUNT);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [payWith, setPayWith] = useState<PayAsset>("USDG");
  const [touched, setTouched] = useState(false);
  // Workspace orders (/checkout?org=org_...): the signed-in member's organization, its memo and cost center, and the
  // org policy (an approval first when the policy asks for one).
  const orgId = (() => {
    const o = params.get("org");
    return o && o === chosenOrg() && sessionToken() ? o : null;
  })();
  const [memo, setMemo] = useState("");
  const [costCenter, setCostCenter] = useState("");
  const approvalRequestId = params.get("approval") ?? undefined;
  const [pendingApproval, setPendingApproval] = useState<{ id: string; expiresAt: string } | null>(
    null,
  );

  const [phase, setPhase] = useState<Phase>("form");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteError, setQuoteError] = useState<Error | null>(null);
  const [step, setStep] = useState("");
  const [payError, setPayError] = useState<string | null>(null);
  // the quote on screen is one this page asked for on its own, not the buyer
  const [requoted, setRequoted] = useState(false);
  // the order whose price lock ended on screen: it is not put to the wallet any more
  const [endedId, setEndedId] = useState<string | null>(null);

  // A payment this browser started and did not finish comes first: after a refresh, a timeout or a declined later
  // transaction the same order is checked and continued, never offered again as a new payment.
  const started = useStartedPayments("order");
  const thisStarted = started.find((e) => e.id === quote?.orderId);
  // the quote on screen was paid in another tab, or its order closed
  const taken = phase !== "signing" && !!thisStarted?.settled;
  const unfinished =
    phase === "signing" ? undefined : ((taken ? undefined : thisStarted) ?? blocking(started));

  // payments whose box was on this page and that were settled since; takenNotice speaks for the quote on screen
  const arrived = useArrived(started, unfinished ? [unfinished.id] : []).filter(
    (e) => e.id !== quote?.orderId,
  );
  const [toppingUp, setToppingUp] = useState(false);

  const products = catalog.state === "ready" ? catalog.data.products : [];
  const payOptions: PayAsset[] =
    catalog.state === "ready" ? (catalog.data.payWith ?? ["USDG"]) : ["USDG"];
  const product = products.find((p) => p.id === productId);

  useEffect(() => {
    if (!productId && products.length > 0) setProductId(products[0]?.id ?? "");
  }, [products, productId]);

  // work on another card: the box of an earlier payment does not lead away from it
  const otherWork = quote
    ? quote.orderId !== unfinished?.id
    : !!(email || name || memo || costCenter) ||
      amount !== AMOUNT ||
      payWith !== "USDG" ||
      productId !== (params.get("product") || (products[0]?.id ?? ""));

  const amountMicros = parseUsd(amount);
  const formErrors = useMemo(() => {
    const e: Record<string, string> = {};
    if (!product) e.product = "Pick a card.";
    if (amountMicros === null) e.amount = "Enter an amount in USD, up to 2 decimals.";
    else if (
      product &&
      (amountMicros < BigInt(product.minUsdMicros) || amountMicros > BigInt(product.maxUsdMicros))
    )
      e.amount = `This card takes ${usd(product.minUsdMicros)} to ${usd(product.maxUsdMicros)}.`;
    if (!EMAIL_RE.test(email.trim())) e.email = "Enter the recipient’s email.";
    if (name.trim().length < 2) e.name = "The network requires a cardholder name.";
    return e;
  }, [product, amountMicros, email, name]);

  const usdgBal = useReadContract({
    address: config.usdg,
    abi: erc20Abi,
    functionName: "balanceOf",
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
    setPhase("quoting");
    setQuoteError(null);
    setPayError(null);
    try {
      const body = {
        buyer: address,
        productId,
        amountUsd: amount.trim(),
        recipientEmail: email.trim(),
        cardholderName: name.trim(),
        payWith,
      };
      let q: Quote;
      if (orgId) {
        const org = {
          ...(memo.trim() ? { memo: memo.trim() } : {}),
          ...(costCenter.trim() ? { costCenter: costCenter.trim() } : {}),
        };
        if (!approvalRequestId) {
          const { cardholderName: _n, ...proposal } = body;
          const decision = await orgApi.propose(orgId, { ...proposal, ...org });
          if (decision.decision === "needs_approval") {
            setPendingApproval({ id: decision.approvalRequestId, expiresAt: decision.expiresAt });
            setPhase("form");
            return;
          }
        }
        q = await orgApi.quote(orgId, {
          ...body,
          ...org,
          ...(approvalRequestId ? { approvalRequestId } : {}),
        });
      } else {
        q = await api.quote(body);
      }
      setQuote(q);
      setPhase("review");
    } catch (e) {
      setQuote(null);
      setQuoteError(e as Error);
      setPhase("form");
    }
  }, [
    address,
    productId,
    amount,
    email,
    name,
    payWith,
    orgId,
    memo,
    costCenter,
    approvalRequestId,
  ]);

  // the buyer asked for this one, so the page may renew it once
  const askQuote = () => {
    setRequoted(false);
    void getQuote();
  };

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
    const cardLater = quote.topupRequired === true;
    return checkPayment({ feeSafe: config.feeSafe, fees: quote.fees, cardLater }, () => {
      const { unit, total } = shownTotalOf(quote);
      if (contractPath && quote.contract) {
        // contract mode checks the order's Relay id against the quote's deposit id; refuse a quote without one
        if (quote.depositId === undefined)
          throw new DecodeRefused("no deposit id to check the deposit against");
        return decodeContract(quote.contract, allowedFor(address, quote), total).decoded;
      }
      return decodeCheckoutBatch(toCalls(quote.calls), allowedFor(address, quote), total, unit);
    });
  }, [quote, address, contractPath]);

  // when the 15-minute lock ends while the buyer is still reviewing: one new quote, then the buyer has to ask
  useEffect(() => {
    if (!quote || phase !== "review" || thisStarted) return;
    const left = msLeft(quote.lockedUntil, Date.now());
    const t = setTimeout(() => {
      setEndedId(quote.orderId);
      if (atLockEnd(requoted) === "expired") return;
      setRequoted(true);
      void getQuote();
    }, left + 250);
    return () => clearTimeout(t);
  }, [quote, phase, getQuote, thisStarted, requoted]);

  // a quote belongs to one wallet; a different wallet must quote again
  const quotedFor = useRef(address);
  useEffect(() => {
    if (quotedFor.current === address) return;
    quotedFor.current = address;
    setQuote(null);
    setPhase((p) => (p === "review" ? "form" : p));
  }, [address]);

  async function pay() {
    if (!quote || !address || !decode || !("ok" in decode)) return;
    const { unit, total } = shownTotalOf(quote);
    setPayError(null);
    setPhase("signing");
    try {
      const stillValid = () => msLeft(quote.lockedUntil, Date.now()) > 0;
      const ref = { id: quote.orderId, kind: "order" as const };
      // told at once, so the server looks for the payment even if this page is closed before the last step
      const onHashes = (hashes: string[]) =>
        void api.submitted(quote.orderId, hashes).catch(() => undefined);
      const res =
        contractPath && quote.contract
          ? await signAndSendContract({
              pay: ref,
              account: address,
              chainId: CHAIN_ID,
              contract: quote.contract,
              allowed: allowedFor(address, quote),
              shownTotal: total,
              stillValid,
              onStep: setStep,
              onHashes,
            })
          : await decodeAndSend({
              pay: ref,
              account: address,
              chainId: CHAIN_ID,
              calls: quote.calls,
              allowed: allowedFor(address, quote),
              shownTotal: total,
              unit,
              stillValid,
              onStep: setStep,
              onHashes,
            });
      const sentHashes = paymentHashes(decode.ok, res);
      let note = "";
      if (sentHashes.length > 0) {
        setStep("Recording the payment");
        try {
          await api.submitted(quote.orderId, sentHashes);
        } catch (e) {
          note = e instanceof ApiError && e.status === 404 ? "unrecorded" : "failed";
        }
      }
      const qs = new URLSearchParams({ tx: res.hashes.join(",") });
      if (note) qs.set("note", note);
      navigate(`/order/${encodeURIComponent(quote.orderId)}?${qs}`);
    } catch (e) {
      setPayError(e instanceof DecodeRefused ? e.message : walletError(e));
      setPhase("review");
    } finally {
      setStep("");
    }
  }

  const wrongChain = isConnected && chainId !== CHAIN_ID;
  const canQuote =
    Object.keys(formErrors).length === 0 &&
    isConnected &&
    !wrongChain &&
    phase === "form" &&
    !!config.feeSafe &&
    !unfinished;
  const expired =
    !!quote &&
    phase === "review" &&
    !unfinished &&
    endedId === quote.orderId &&
    atLockEnd(requoted) === "expired";
  const show = (k: string) => touched && formErrors[k];

  const unfinishedBox = (
    <>
      {settledNotices(arrived)}
      {unfinished && (
        <UnfinishedOrder
          key={unfinished.id}
          entry={unfinished}
          stay={otherWork || toppingUp}
          onAside={() => {
            // a quote for another order is not what was put away
            if (quote?.orderId !== unfinished.id) return;
            setQuote(null);
            setPayError(null);
            setPhase("form");
          }}
        />
      )}
    </>
  );

  if (catalog.state === "loading") return <Loading label="Loading the card catalogue" />;
  if (catalog.state === "error")
    return (
      <div className="page">
        <h1>Buy a card</h1>
        {unfinishedBox}
        <ErrorBox error={catalog.error} retry={catalog.reload} />
      </div>
    );
  if (products.length === 0)
    return (
      <div className="page">
        <h1>Buy a card</h1>
        {unfinishedBox}
        <p className="muted">
          No cards are on offer right now. The catalogue follows the Provider; check back later.
        </p>
      </div>
    );

  const { kestrelFeeBps } = catalog.data;
  const locked = phase === "review" || phase === "signing" || phase === "quoting";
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
    unit === "ETH"
      ? ethBal.data
        ? eth(ethBal.data.value)
        : undefined
      : usdgBal.data !== undefined
        ? usdg(usdgBal.data)
        : undefined;
  // a payment the wallet cannot cover is never put to it
  const short = holdsLess(unit === "ETH" ? ethBal.data?.value : usdgBal.data, shown?.total);

  return (
    <div className="page checkout">
      <div className="page-head">
        <h1>Buy a card</h1>
        <p className="muted">
          One card per order. Every fee is shown before you sign, and the site decodes the payment
          before your wallet is asked for anything.
        </p>
      </div>

      {!config.feeSafe && <Notice tone="error">{NO_FEE_SAFE}.</Notice>}
      {unfinishedBox}

      <div className="checkout-grid">
        <form
          className="k-glass live-panel form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (canQuote) askQuote();
          }}
        >
          <fieldset disabled={locked}>
            <legend>Card</legend>
            <CardPicker products={products} chosen={productId} onChoose={setProductId} />
            {show("product") && <span className="field-error">{formErrors.product}</span>}
            {product && <CardTerms product={product} />}
            <label>
              <span>Amount (USD)</span>
              <input
                className="amount-input"
                inputMode="decimal"
                autoComplete="off"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                aria-invalid={!!show("amount")}
              />
              {show("amount") && <span className="field-error">{formErrors.amount}</span>}
            </label>
            <AmountChips
              amount={amount}
              min={product && BigInt(product.minUsdMicros)}
              max={product && BigInt(product.maxUsdMicros)}
              onPick={setAmount}
            />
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
                aria-invalid={!!show("email")}
              />
              {show("email") && <span className="field-error">{formErrors.email}</span>}
            </label>
            <label>
              <span>Cardholder name</span>
              <input
                autoComplete="name"
                value={name}
                maxLength={80}
                onChange={(e) => setName(e.target.value)}
                aria-invalid={!!show("name")}
              />
              {show("name") && <span className="field-error">{formErrors.name}</span>}
            </label>
          </fieldset>
          {orgId && (
            <fieldset disabled={locked}>
              <legend>Workspace record</legend>
              <label>
                <span>Memo</span>
                <input value={memo} maxLength={200} onChange={(e) => setMemo(e.target.value)} />
              </label>
              <label>
                <span>Cost center</span>
                <input
                  value={costCenter}
                  maxLength={64}
                  onChange={(e) => setCostCenter(e.target.value)}
                />
              </label>
              {approvalRequestId && (
                <p className="small muted">
                  Paying under approval request <span className="mono">{approvalRequestId}</span>.
                  Use the same card, amount, recipient, wallet, memo and cost center that were
                  approved.
                </p>
              )}
            </fieldset>
          )}
          {pendingApproval && (
            <Notice tone="warn">
              Your organization's policy needs approval for this order before it can be paid.
              Approval request <span className="mono">{pendingApproval.id}</span> is open until{" "}
              {new Date(pendingApproval.expiresAt).toLocaleString()}. An approver can review it at{" "}
              <Link to={`/dashboard/approvals?request=${encodeURIComponent(pendingApproval.id)}`}>
                Approvals
              </Link>
              ; once it is approved, come back with the same details to pay.
            </Notice>
          )}
          <fieldset disabled={locked}>
            <legend>Pay with</legend>
            <div className="radio-row">
              {payOptions.map((a) => (
                <label key={a} className="radio">
                  <input
                    type="radio"
                    name="payWith"
                    checked={payWith === a}
                    onChange={() => setPayWith(a)}
                  />
                  <span>{a} on Robinhood Chain</span>
                </label>
              ))}
            </div>
            {payWith === "ETH" && (
              <p className="small muted">
                The ETH amount is locked for 15 minutes once quoted. The USD figure next to it is an
                estimate.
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
              Your wallet is on another chain.{" "}
              <button
                type="button"
                className="link"
                onClick={() => switchChain({ chainId: CHAIN_ID })}
              >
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
          {phase === "form" && (
            <button
              type="submit"
              className="k-button live-block"
              disabled={!isConnected || wrongChain || !config.feeSafe || !!unfinished}
            >
              Get a quote
            </button>
          )}
          {phase === "quoting" && <Loading label="Building your quote" />}
          {phase === "review" && !unfinished && (
            <button
              type="button"
              className="k-button subtle live-block"
              onClick={() => {
                setQuote(null);
                setPhase("form");
              }}
            >
              Change details
            </button>
          )}
        </form>

        <aside className="k-glass live-panel review" aria-live="polite">
          <CardArt
            network={product?.network}
            amountMicros={quote?.fees.cardMicros ?? amountMicros?.toString()}
            amountLabel="Amount"
          />
          {!quote && (
            <>
              <h2>What it costs</h2>
              {product &&
                kestrelFeeBps !== undefined &&
                amountMicros !== null &&
                !formErrors.amount && (
                  <EstimateTable
                    product={product}
                    kestrelFeeBps={kestrelFeeBps}
                    amountMicros={amountMicros}
                  />
                )}
              <p className="small muted">
                Fill in the card and recipient, connect a wallet on Robinhood Chain, and get a
                quote. It has the exact figures, the bridge fee included, before anything is signed.
              </p>
            </>
          )}
          {quote && (
            <>
              <h2>Your quote</h2>
              {requoted && phase === "review" && !expired && (
                <Notice>
                  The previous price lock ended, so this is a new quote. Check the figures again.
                </Notice>
              )}
              <LockCountdown
                until={quote.lockedUntil}
                asset={unit}
                ended={
                  phase === "review" && !unfinished && !taken && atLockEnd(requoted) === "requote"
                    ? "Getting a new quote."
                    : undefined
                }
              />
              {expired && (
                <>
                  <Notice tone="warn">
                    This price has expired and can no longer be paid. Get a fresh price to go on.
                  </Notice>
                  <button
                    type="button"
                    className="k-button live-block"
                    disabled={wrongChain}
                    onClick={askQuote}
                  >
                    Get a fresh price
                  </button>
                </>
              )}
              <FeeTable
                fees={quote.fees}
                caption="Fees in USD"
                cardLater={quote.topupRequired === true}
              />
              {quote.pay && (
                <p className="pay-line">
                  You pay{" "}
                  <strong className="mono">
                    {quote.pay.asset === "ETH"
                      ? ethWithUsd(quote.pay.amount, quote.ethUsdPrice8)
                      : usdg(quote.pay.amount)}
                  </strong>
                </p>
              )}
              {unit === "ETH" && (
                <p className="small muted">
                  Fees above are USD estimates at the locked ETH price. The ETH amount is what your
                  wallet sends, and it is locked for 15 minutes.
                </p>
              )}
              {quote.topupRequired && (
                <Notice>
                  This card is paid in two steps. This payment issues the card with a zero balance.
                  Once it is issued, the order page asks for a second payment that loads the card
                  {quote.topupEstimate
                    ? ` (about ${usd(quote.topupEstimate.providerMicros)} plus a Kestrel fee of ${usd(quote.topupEstimate.kestrelFeeMicros)} and the bridge fee)`
                    : ""}
                  .
                  {quote.topupEstimate && (
                    <>
                      {" "}
                      Both payments together: about{" "}
                      <strong className="mono">
                        {usd(
                          (
                            BigInt(quote.fees.totalMicros) +
                            BigInt(quote.topupEstimate.providerMicros) +
                            BigInt(quote.topupEstimate.kestrelFeeMicros)
                          ).toString(),
                        )}
                      </strong>{" "}
                      plus the bridge fee of the second payment.
                    </>
                  )}
                  {unit === "ETH" && (
                    <>
                      {" "}
                      <strong>
                        The second payment is made in USDG on Robinhood Chain, not in ETH.
                      </strong>{" "}
                      Your wallet will need{" "}
                      {quote.topupEstimate
                        ? `about ${usdg(BigInt(quote.topupEstimate.providerMicros) + BigInt(quote.topupEstimate.kestrelFeeMicros))} plus the bridge fee`
                        : `${usdg(quote.fees.cardMicros)} plus fees`}{" "}
                      for it.
                    </>
                  )}
                </Notice>
              )}
              {decode && "ok" in decode && <DecodedLines decoded={decode.ok} unit={unit} />}
              {decode && "ok" in decode && contractPath && (
                <p className="small muted">
                  Your wallet signs one USDG permit for exactly this amount, then sends one
                  transaction to the Kestrel checkout contract, which pays the Relay deposit and the
                  fee in that same transaction.
                </p>
              )}
              {decode && "refused" in decode && (
                <Notice tone="error">
                  <strong>{decode.refused}.</strong> The payment returned by the server does not
                  match what this site expects, so your wallet will not be asked to sign it.
                </Notice>
              )}
              {short && (
                <Notice tone="warn">
                  Your wallet holds less {unit} on Robinhood Chain than this total. Top up first
                  (below) or pay with the other asset.
                </Notice>
              )}
              {payError && !taken && <Notice tone="error">{payError}</Notice>}
              {step && <p className="step">{step}…</p>}
              {taken && takenNotice(quote.orderId)}
              {!unfinished && !taken && (
                <button
                  type="button"
                  className="k-button live-block"
                  disabled={
                    !decode ||
                    !("ok" in decode) ||
                    phase !== "review" ||
                    endedId === quote.orderId ||
                    wrongChain ||
                    short
                  }
                  onClick={() => void pay()}
                >
                  {phase === "signing" ? "Waiting for your wallet…" : "Pay and sign"}
                </button>
              )}
              <p className="small muted">
                Payments settle on Robinhood Chain and are final; refunds are issued in USDG on
                Robinhood Chain, to the paying wallet, only for unfulfilled orders. Order{" "}
                <span className="mono">{quote.orderId}</span>.
              </p>
            </>
          )}
        </aside>
      </div>

      <TopupPanel sources={catalog.data.topupSources ?? []} onUsed={() => setToppingUp(true)} />

      <p className="small muted">
        Already paid? <Link to="/order">Look up your order</Link>.
      </p>
    </div>
  );
}
