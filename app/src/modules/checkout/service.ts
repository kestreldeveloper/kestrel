import { decodeFunctionData, encodeFunctionData, erc20Abi, type Hex, keccak256, toHex } from 'viem';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { hintSource } from '../../lib/ratelimit';
import { getRedis } from '../../lib/redis';
import {
  type Call,
  type ContractOrder,
  DecodeRefused,
  decodeCheckoutBatch,
  type WireContract,
} from '../../shared/decode';
import { saveRecipient } from '../delivery/service';
import { assessCheckout, reserveCards } from '../fraud';
import { recordBuiltOrder } from '../orders/repository';
import { type OrgCheckout, orgCheckoutGate } from '../orgs/gate';
import { getProvider, type Invoice, ProviderError } from '../provider';
import { dailyLimitError } from '../provider/izipay-daily';
import { NATIVE, quoteInvoicePay } from '../relay/client';
import {
  buildPermit,
  contractDeps,
  contractToWire,
  hashOrder,
  orderIdBytes32,
  payWithPermitCall,
} from './contract';
import { assertQuoteIsSafe, depositoryAbi, QuoteRefused } from './guard';
import { issueClient } from './issue-client';
import {
  ethUsdPrice8,
  microsToWeiDown,
  microsToWeiUp,
  pricesAgree,
  relayUsdMicros,
  weiToMicros,
} from './price';

// Single-card checkout (spec section 3, todo 03): Provider invoice -> Relay EXACT_OUTPUT quote -> guard -> one
// batch the buyer signs (approve, deposit, Kestrel fee). Kestrel never holds the card price.

/** Injectable for tests (fee Safe is set at deploy; checkout refuses while it is empty). */
export const checkoutSettings = {
  feeSafe: () => config.FEE_SAFE_ADDRESS,
  now: () => Date.now(),
  provider: () => getProvider(),
};

export type CheckoutOrder = {
  orderId: string;
  status: 'built';
  buyer: `0x${string}`;
  productId: string;
  amountMicros: string;
  recipientEmailHash: string;
  invoiceId: string;
  invoiceExpiresAt: number;
  /** What the buyer pays with; amountIn and total are in its unit (USDG micros or wei). */
  payWith: 'USDG' | 'ETH';
  /** Chainlink ETH/USD (8 decimals) used for an ETH order. */
  ethUsdPrice8?: string;
  total: string;
  relayRequestId: string;
  /** The Relay deposit id (protocol order id) the deposit call carries; clients bind their decode to it (SDK-02).
   * Always set on a new order; optional in the type for rows stored before it existed. */
  depositId?: string;
  amountIn: string;
  providerFeeMicros: string;
  relayFeeMicros: string;
  kestrelFeeMicros: string;
  totalMicros: string;
  /** The most the total may reach: the Relay cap plus the Kestrel fee (shown before signing). */
  maxTotalMicros: string;
  lockedUntil: number;
  batchHash: Hex;
  calls: { to: `0x${string}`; data: Hex; value: string }[];
  /**
   * USDG orders while CHECKOUT_ADDRESS is set: the one-transaction path through KestrelCheckout for wallets without
   * atomic batching. The buyer signs `permitTypedData`, fills v, r, s into `call` and sends that one transaction.
   */
  contract?: CheckoutContract;
  /**
   * Audit MON-L3: the hint source of the network that asked for the quote (never returned to clients). Its payment
   * hints get reserved slots and their own budget on POST .../submitted.
   */
  clientSource?: string;
  /**
   * Two-step card Provider (izipay): 'card' (default) is the order the buyer quoted; when `topupRequired` its payment
   * is the Provider's issue invoice only and carries no Kestrel fee. 'topup' is the second payment, built once the
   * card is issued (card-topup.ts): it pays the card's face value on the Provider's top-up invoice plus the Kestrel
   * fee, less any fee already paid for this card.
   */
  leg?: 'card' | 'topup';
  /** leg 'topup': the card order it tops up. */
  parentOrderId?: string;
  topupRequired?: boolean;
  /** leg 'card' with topupRequired: what the second payment is expected to cost, shown before the first signature. */
  topupEstimate?: { providerMicros: string; kestrelFeeMicros: string };
  /** The fee Safe the batch pays (also for a batch with no fee transfer); never returned to clients. */
  feeSafe?: string;
  createdAt: number;
};

export type CheckoutContract = {
  address: `0x${string}`;
  order: WireContract['order'];
  orderHash: Hex;
  permitTypedData: WireContract['permitTypedData'];
  /** payWithPermit(order, deadline, v, r, s) with v, r, s zero: the client fills them from the permit signature. */
  call: { to: `0x${string}`; data: Hex; value: string };
};

const ORDER_TTL_SEC = 3 * 24 * 3600;
const orderKey = (id: string) => `checkout:order:${id}`;
const EMAIL_RE = /^[^\s@,]{1,64}@[^\s@,]+\.[^\s@,]{2,}$/;

export const kestrelFee = (amountMicros: bigint, bps: number) =>
  (amountMicros * BigInt(bps) + 9_999n) / 10_000n;

/** What a Provider invoice asks for, in USD micros (rounded up). */
export const invoiceMicros = (inv: Pick<Invoice, 'payAmount' | 'payDecimals'>): bigint => {
  if (inv.payDecimals <= 6) return inv.payAmount * 10n ** BigInt(6 - inv.payDecimals);
  const d = 10n ** BigInt(inv.payDecimals - 6);
  return (inv.payAmount + d - 1n) / d;
};

/** The most Relay may take to deliver `owedMicros`: the flat and bps caps above it (a dearer quote is refused). */
export const relayCap = (owedMicros: bigint) =>
  owedMicros + config.RELAY_MAX_FEE_MICROS + (owedMicros * BigInt(config.RELAY_MAX_FEE_BPS)) / 10_000n;

export function batchHash(calls: Call[]): Hex {
  return keccak256(toHex(JSON.stringify(calls.map((c) => [c.to.toLowerCase(), c.data, c.value.toString()]))));
}

export type CheckoutRequest = {
  buyer: `0x${string}`;
  productId: string;
  amountMicros: bigint;
  recipientEmail: string;
  cardholderName?: string;
  payWith?: 'USDG' | 'ETH';
  /** Client IP and country from the request (null when unknown); the fraud checks run before anything is created. */
  ip?: string | null;
  country?: string | null;
  /** An organization order (orgs module): the member's role, the org policy and approvals are checked first. */
  org?: OrgCheckout;
};

export async function createCheckout(req: CheckoutRequest): Promise<CheckoutOrder> {
  if (!req.org) return buildCheckout(req);
  if (!EMAIL_RE.test(req.recipientEmail)) throw new AppError('VALIDATION', 'Recipient email is not valid.');
  const hold = await orgCheckoutGate({
    ...req.org,
    productId: req.productId,
    amountMicros: req.amountMicros,
    recipientEmail: req.recipientEmail,
    buyer: req.buyer,
    payWith: req.payWith ?? 'USDG',
  });
  try {
    const order = await buildCheckout(req);
    await hold.commit({ orderId: order.orderId, amountMicros: req.amountMicros });
    return order;
  } finally {
    await hold.release();
  }
}

async function buildCheckout(req: CheckoutRequest): Promise<CheckoutOrder> {
  const payWith = req.payWith ?? 'USDG';
  const feeSafe = checkoutSettings.feeSafe();
  if (!feeSafe) throw new AppError('NO_CAPACITY', 'Checkout is not open yet.');
  if (!EMAIL_RE.test(req.recipientEmail)) throw new AppError('VALIDATION', 'Recipient email is not valid.');
  await assessCheckout({
    buyer: req.buyer,
    recipientEmail: req.recipientEmail,
    ip: req.ip ?? null,
    country: req.country ?? null,
    amountMicros: req.amountMicros,
  });
  // r1b area A: the card is reserved on every velocity window BEFORE any Provider or Relay call
  const hold = await reserveCards({
    buyer: req.buyer,
    ip: req.ip ?? null,
    orgId: req.org?.orgId ?? null,
    cards: [{ micros: req.amountMicros, email: req.recipientEmail }],
  });
  const provider = checkoutSettings.provider();
  const twoStep = provider.faceValue === 'topup';
  const orderId = `ord_${crypto.randomUUID().replaceAll('-', '')}`;
  const now = checkoutSettings.now();
  // a build that fails before an invoice is asked for gives its reservation back; after that it counts until it
  // expires (the invoice exists and the upstream budget is spent)
  let invoiceAsked = false;
  try {
    const quote = await provider.quote(req.productId, req.amountMicros);
    if (twoStep && !quote.legs) throw new ProviderError('unknown', 'invalid_response', 'NO_LEGS');
    // a Provider with a cards-per-day limit rations it per client (provider/izipay-daily.ts)
    const client = provider.holdIssues
      ? await issueClient({ buyer: req.buyer, ip: req.ip ?? null, orgId: req.org?.orgId ?? null })
      : undefined;
    invoiceAsked = true;
    const invoice = await provider.createInvoice({
      productId: req.productId,
      amountMicros: req.amountMicros,
      recipientEmail: req.recipientEmail,
      cardholderName: req.cardholderName,
      idemKey: orderId,
      ...(client ? { client } : {}),
    });
    // two-step: this payment is the issue invoice only (no Kestrel fee); the face value and the whole Kestrel fee
    // are the second payment, once the card is issued
    const owedMicros = twoStep ? invoiceMicros(invoice) : quote.wholesaleMicros;
    if (twoStep && owedMicros > (quote.legs?.issueMicros ?? 0n) + 1_000_000n)
      throw new ProviderError('rejected', 'validation', 'INVOICE_ABOVE_QUOTE');
    const feeMicros = twoStep ? 0n : kestrelFee(req.amountMicros, config.KESTREL_FEE_BPS);
    const pay = await buildInvoicePayment({
      orderId,
      buyer: req.buyer,
      payWith,
      feeSafe,
      invoice,
      owedMicros,
      feeMicros,
      now,
    });
    const order: CheckoutOrder = {
      orderId,
      status: 'built',
      buyer: req.buyer,
      productId: req.productId,
      amountMicros: req.amountMicros.toString(),
      recipientEmailHash: keccak256(toHex(req.recipientEmail.toLowerCase())),
      invoiceId: invoice.invoiceId,
      invoiceExpiresAt: invoice.expiresAt.getTime(),
      ...pay.fields,
      providerFeeMicros: (twoStep ? owedMicros : quote.feeMicros).toString(),
      ...(twoStep
        ? {
            leg: 'card' as const,
            topupRequired: true,
            topupEstimate: {
              providerMicros: (quote.legs?.topupMicros ?? 0n).toString(),
              kestrelFeeMicros: kestrelFee(req.amountMicros, config.KESTREL_FEE_BPS).toString(),
            },
          }
        : {}),
      ...(req.ip ? { clientSource: hintSource(req.ip) } : {}),
      createdAt: now,
    };
    // counted before it is stored: a reservation that expired is refused here, never committed past a limit; the
    // buyer wallet is held only until this invoice expires (r2-money-01: it is committed when a payment lands)
    await hold.commit([orderId], [invoice.expiresAt.getTime()]);
    // recorded before it is returned; the order row in Postgres is the record the worker settles from, the Redis
    // copy serves the status page
    await storeBuiltOrder(order);
    await saveRecipient(orderId, req.recipientEmail);
    return order;
  } catch (error) {
    // no card left for today: nothing was asked for, so the buyer's own limits are not used up
    if (!invoiceAsked || (error instanceof ProviderError && error.code?.startsWith('DAILY_CARD_')))
      await hold.release();
    throw buildError(error);
  }
}

/** A build failure as the API answers it (Relay or decode refusals and Provider errors are never shown raw). */
export function buildError(error: unknown): unknown {
  if (error instanceof QuoteRefused || error instanceof DecodeRefused)
    return new AppError(
      'UPSTREAM_UNAVAILABLE',
      'The payment route did not pass our checks. Please try again.',
    );
  const daily = dailyLimitError(error);
  if (daily) return daily;
  if (error instanceof ProviderError)
    return new AppError(
      error.outcome === 'rejected' ? 'VALIDATION' : 'UPSTREAM_UNAVAILABLE',
      error.outcome === 'rejected'
        ? 'The card provider refused this card.'
        : 'The card provider is unavailable.',
    );
  return error;
}

/** Stores a built order: Redis first (NX keeps one payment per order), then the Postgres row the worker settles. */
export async function storeBuiltOrder(order: CheckoutOrder): Promise<void> {
  if (!(await getRedis().set(orderKey(order.orderId), JSON.stringify(order), 'EX', ORDER_TTL_SEC, 'NX')))
    throw new AppError('CONFLICT', 'This order already has a payment.');
  await recordBuiltOrder(order);
}

type PaymentFields = Pick<
  CheckoutOrder,
  | 'payWith'
  | 'ethUsdPrice8'
  | 'total'
  | 'relayRequestId'
  | 'depositId'
  | 'amountIn'
  | 'relayFeeMicros'
  | 'kestrelFeeMicros'
  | 'totalMicros'
  | 'maxTotalMicros'
  | 'lockedUntil'
  | 'batchHash'
  | 'calls'
  | 'contract'
  | 'feeSafe'
>;

/**
 * The buyer's payment of one Provider invoice (both payments of a two-step card use it): Relay EXACT_OUTPUT quote to
 * the invoice, the guard, the batch (USDG: approve + deposit [+ fee transfer]; ETH: deposit [+ fee]; no fee call when
 * the fee is 0), the server-side decode the site runs, and the KestrelCheckout section. `owedMicros` is what the
 * invoice costs in USD (Relay may add at most the caps above it).
 */
export async function buildInvoicePayment(p: {
  orderId: string;
  buyer: `0x${string}`;
  payWith: 'USDG' | 'ETH';
  feeSafe: string;
  invoice: Invoice;
  owedMicros: bigint;
  feeMicros: bigint;
  now: number;
}): Promise<{ fields: PaymentFields }> {
  const { invoice, payWith, feeSafe, feeMicros } = p;
  const leftMs = invoice.expiresAt.getTime() - p.now;
  if (leftMs < config.MIN_INVOICE_LEFT_SEC * 1000)
    throw new AppError('CONFLICT', 'The card invoice expires too soon. Please start again.');
  const maxInMicros = relayCap(p.owedMicros);
  const price8 = payWith === 'ETH' ? await ethUsdPrice8() : 0n;
  const relayQuote = await quoteInvoicePay({
    user: p.buyer,
    recipient: invoice.payAddress,
    destChainId: invoice.payChain,
    destCurrency: invoice.payToken,
    outUnits: invoice.payAmount,
    payWith,
  });
  const checked = assertQuoteIsSafe(relayQuote, {
    buyer: p.buyer,
    originChainId: 4663,
    originCurrency: payWith === 'ETH' ? NATIVE : config.USDG_ADDRESS,
    recipient: invoice.payAddress,
    destChainId: invoice.payChain,
    destCurrency: invoice.payToken,
    outUnits: invoice.payAmount,
    maxIn: payWith === 'ETH' ? microsToWeiDown(maxInMicros, price8) : maxInMicros,
    allowedTargets: config.RELAY_ALLOWED_TARGETS,
  });
  let calls: Call[];
  let total: bigint;
  let inMicros: bigint;
  if (payWith === 'ETH') {
    inMicros = weiToMicros(checked.amountIn, price8);
    const relayMicros = relayUsdMicros(relayQuote.details.currencyIn.amountUsd);
    if (relayMicros === null || !pricesAgree(inMicros, relayMicros))
      throw new AppError('CONFLICT', 'The ETH price moved. Please get a new quote.');
    const feeWei = feeMicros > 0n ? microsToWeiUp(feeMicros, price8) : 0n;
    calls = [{ to: checked.deposit.to, data: checked.deposit.data, value: checked.amountIn }];
    if (feeWei > 0n) calls.push({ to: feeSafe as `0x${string}`, data: '0x', value: feeWei });
    total = checked.amountIn + feeWei;
  } else {
    inMicros = checked.amountIn;
    calls = [
      {
        to: config.USDG_ADDRESS as `0x${string}`,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'approve',
          args: [checked.depository, checked.amountIn],
        }),
        value: 0n,
      },
      { to: checked.deposit.to, data: checked.deposit.data, value: 0n },
    ];
    if (feeMicros > 0n)
      calls.push({
        to: config.USDG_ADDRESS as `0x${string}`,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'transfer',
          args: [feeSafe as `0x${string}`, feeMicros],
        }),
        value: 0n,
      });
    total = checked.amountIn + feeMicros;
  }
  // the server runs the same check the site runs before the prompt
  decodeCheckoutBatch(
    calls,
    {
      buyer: p.buyer,
      usdg: config.USDG_ADDRESS,
      depositories: config.RELAY_ALLOWED_TARGETS,
      feeSafe,
      // r1b-money-06: the deposit must carry the id the guard bound to this order
      depositId: checked.depositId,
    },
    total,
    payWith,
  );
  const lockedUntil = Math.min(
    p.now + config.PRICE_LOCK_SEC * 1000,
    invoice.expiresAt.getTime() - config.MIN_INVOICE_LEFT_SEC * 1000,
  );
  const contract =
    payWith === 'USDG'
      ? await buildContractPath({
          orderId: p.orderId,
          buyer: p.buyer,
          deposit: checked.deposit.data,
          depository: checked.depository,
          amountIn: checked.amountIn,
          feeMicros,
          feeSafe,
          lockedUntil,
          total,
        })
      : undefined;
  return {
    fields: {
      relayRequestId: checked.requestId,
      depositId: checked.depositId,
      payWith,
      ...(payWith === 'ETH' ? { ethUsdPrice8: price8.toString() } : {}),
      total: total.toString(),
      amountIn: checked.amountIn.toString(),
      relayFeeMicros: (inMicros > p.owedMicros ? inMicros - p.owedMicros : 0n).toString(),
      kestrelFeeMicros: feeMicros.toString(),
      totalMicros: (inMicros + feeMicros).toString(),
      maxTotalMicros: (maxInMicros + feeMicros).toString(),
      lockedUntil,
      batchHash: batchHash(calls),
      calls: calls.map((c) => ({ to: c.to, data: c.data, value: c.value.toString() })),
      ...(contract ? { contract } : {}),
      feeSafe: feeSafe.toLowerCase(),
    },
  };
}

/**
 * The KestrelCheckout section of a USDG order, or undefined while CHECKOUT_ADDRESS is empty. The Order carries the
 * deposit id Relay settles by (the same id the batch's depositErc20 uses) and deadline = the price lock. The server
 * runs the contract-mode decode on it before returning it. A USDG domain that cannot be read or does not match
 * DOMAIN_SEPARATOR() leaves the section out (the batch path still works); a decode refusal fails the order.
 */
async function buildContractPath(p: {
  orderId: string;
  buyer: `0x${string}`;
  deposit: Hex;
  depository: `0x${string}`;
  amountIn: bigint;
  feeMicros: bigint;
  feeSafe: string;
  lockedUntil: number;
  total: bigint;
}): Promise<CheckoutContract | undefined> {
  const checkout = contractDeps.checkout();
  if (!checkout) return undefined;
  const d = decodeFunctionData({ abi: depositoryAbi, data: p.deposit });
  if (d.functionName !== 'depositErc20') throw new DecodeRefused('not a USDG deposit');
  const [, , , depositId] = d.args as readonly [string, string, bigint, Hex];
  const order: ContractOrder = {
    orderId: orderIdBytes32(p.orderId),
    relayRequestId: depositId.toLowerCase() as Hex,
    payer: p.buyer.toLowerCase(),
    depository: p.depository,
    depositAmount: p.amountIn,
    feeAmount: p.feeMicros,
    feeSafe: p.feeSafe.toLowerCase(),
    deadline: BigInt(Math.floor(p.lockedUntil / 1000)),
  };
  let permit: Awaited<ReturnType<typeof buildPermit>>;
  try {
    permit = await buildPermit(checkout, order);
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'USDG permit domain unavailable; contract path not offered');
    return undefined;
  }
  const call = payWithPermitCall(checkout, order, order.deadline);
  decodeCheckoutBatch(
    [call],
    {
      buyer: p.buyer,
      usdg: config.USDG_ADDRESS,
      depositories: config.RELAY_ALLOWED_TARGETS,
      feeSafe: p.feeSafe,
      checkout,
      depositId,
    },
    p.total,
    'USDG',
    { order, permit },
  );
  const wire = contractToWire(order, permit);
  return {
    address: checkout.toLowerCase() as `0x${string}`,
    order: wire.order,
    orderHash: hashOrder(order),
    permitTypedData: wire.permitTypedData,
    call: { to: call.to, data: call.data, value: '0' },
  };
}

export async function getCheckout(orderId: string): Promise<CheckoutOrder | null> {
  if (!/^ord_[0-9a-f]{32}$/.test(orderId)) return null;
  const raw = await getRedis().get(orderKey(orderId));
  return raw ? (JSON.parse(raw) as CheckoutOrder) : null;
}
