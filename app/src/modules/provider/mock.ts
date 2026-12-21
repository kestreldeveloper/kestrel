import { getRedis } from '../../lib/redis';
import { providerFee, sha256 } from './domain';
import {
  type CardProvider,
  type CardStatus,
  type Invoice,
  type InvoiceRequest,
  type InvoiceState,
  type Product,
  ProviderError,
  type TopupInvoice,
  type TopupInvoiceState,
} from './types';

// The mock Provider: the default until a real Provider is chosen (BACKLOG C1). It keeps its state in Redis so the
// API and the worker see the same cards. Invoices are USDT on BNB Chain, like the cheapest live route (D6).

export const BSC_CHAIN_ID = 56;
export const BSC_USDT = '0x55d398326f99059fF775485246999027B3197955' as const;
const BSC_USDT_DECIMALS = 18;
export const INVOICE_TTL_MS = 30 * 60_000;

export const MOCK_CATALOG: readonly Product[] = [
  {
    id: 'visa-us-virtual',
    network: 'visa',
    region: 'US',
    minUsdMicros: 10_000_000n,
    maxUsdMicros: 1_000_000_000n,
    feeBps: 250,
    feeFlatMicros: 1_000_000n,
    applePay: true,
    expiryMonths: 12,
    rules: 'Non-reloadable. No ATM. Up to 1,000 USD per 7 days. US merchants only.',
  },
  {
    id: 'mastercard-global-virtual',
    network: 'mastercard',
    region: 'GLOBAL',
    minUsdMicros: 10_000_000n,
    maxUsdMicros: 500_000_000n,
    feeBps: 300,
    feeFlatMicros: 1_500_000n,
    applePay: false,
    expiryMonths: 6,
    rules: 'Non-reloadable. No ATM. Online merchants only.',
  },
];

type StoredInvoice = {
  invoiceId: string;
  productId: string;
  amountMicros: string;
  payAmount: string;
  payAddress: `0x${string}`;
  expiresAt: number;
  state: InvoiceState;
  cardId?: string;
};
type StoredCard = { cardId: string; invoiceId: string; status: CardStatus; last4: string | null };

const key = (...parts: string[]) => `provider:mock:${parts.join(':')}`;

function product(productId: string): Product {
  const found = MOCK_CATALOG.find((p) => p.id === productId);
  if (!found) throw new ProviderError('rejected', 'validation', 'UNKNOWN_PRODUCT');
  return found;
}

function inRange(p: Product, amountMicros: bigint): void {
  if (amountMicros < p.minUsdMicros || amountMicros > p.maxUsdMicros)
    throw new ProviderError('rejected', 'validation', 'AMOUNT_OUT_OF_RANGE');
}

async function loadInvoice(invoiceId: string): Promise<StoredInvoice> {
  const raw = await getRedis().get(key('invoice', invoiceId));
  if (!raw) throw new ProviderError('rejected', 'validation', 'UNKNOWN_INVOICE');
  const inv = JSON.parse(raw) as StoredInvoice;
  if (inv.state === 'open' && Date.now() >= inv.expiresAt) inv.state = 'expired';
  return inv;
}

async function loadCard(cardId: string): Promise<StoredCard> {
  const raw = await getRedis().get(key('card', cardId));
  if (!raw) throw new ProviderError('rejected', 'validation', 'UNKNOWN_CARD');
  return JSON.parse(raw) as StoredCard;
}

const save = (k: string, v: unknown) => getRedis().set(k, JSON.stringify(v));

function toInvoice(inv: StoredInvoice): Invoice {
  return {
    invoiceId: inv.invoiceId,
    payChain: BSC_CHAIN_ID,
    payToken: BSC_USDT,
    payAddress: inv.payAddress,
    payAmount: BigInt(inv.payAmount),
    payDecimals: BSC_USDT_DECIMALS,
    expiresAt: new Date(inv.expiresAt),
  };
}

export const mockProvider: CardProvider = {
  kind: 'mock',
  async catalog() {
    return MOCK_CATALOG.map((p) => ({ ...p }));
  },
  async quote(productId, amountMicros) {
    const p = product(productId);
    inRange(p, amountMicros);
    const feeMicros = providerFee(amountMicros, p.feeBps, p.feeFlatMicros);
    return { productId, amountMicros, feeMicros, wholesaleMicros: amountMicros + feeMicros, etaSeconds: 60 };
  },
  async createInvoice(req: InvoiceRequest) {
    const p = product(req.productId);
    inRange(p, req.amountMicros);
    const redis = getRedis();
    const existing = await redis.get(key('idem', 'invoice', req.idemKey));
    if (existing) return toInvoice(await loadInvoice(existing));
    const invoiceId = `inv_${crypto.randomUUID().replaceAll('-', '')}`;
    const wholesale = req.amountMicros + providerFee(req.amountMicros, p.feeBps, p.feeFlatMicros);
    const inv: StoredInvoice = {
      invoiceId,
      productId: p.id,
      amountMicros: req.amountMicros.toString(),
      // USD micros (6 dp) to USDT on BNB Chain (18 dp)
      payAmount: (wholesale * 10n ** 12n).toString(),
      payAddress: `0x${sha256(invoiceId).slice(0, 40)}`,
      expiresAt: Date.now() + INVOICE_TTL_MS,
      state: 'open',
    };
    // first writer wins: a racing duplicate returns the stored invoice
    if (!(await redis.set(key('idem', 'invoice', req.idemKey), invoiceId, 'NX'))) {
      return toInvoice(await loadInvoice((await redis.get(key('idem', 'invoice', req.idemKey))) as string));
    }
    await save(key('invoice', invoiceId), inv);
    return toInvoice(inv);
  },
  async invoiceState(invoiceId) {
    return (await loadInvoice(invoiceId)).state;
  },
  async issue(invoiceId, idemKey) {
    const redis = getRedis();
    const prior = await redis.get(key('idem', 'issue', idemKey));
    if (prior) return { cardId: prior };
    const inv = await loadInvoice(invoiceId);
    if (inv.cardId) return { cardId: inv.cardId };
    if (inv.state !== 'paid') throw new ProviderError('rejected', 'validation', 'INVOICE_NOT_PAID');
    const cardId = `card_${crypto.randomUUID().replaceAll('-', '')}`;
    if (!(await redis.set(key('idem', 'issue', idemKey), cardId, 'NX')))
      return { cardId: (await redis.get(key('idem', 'issue', idemKey))) as string };
    inv.cardId = cardId;
    await save(key('invoice', invoiceId), inv);
    await save(key('card', cardId), {
      cardId,
      invoiceId,
      status: 'pending',
      last4: null,
    } satisfies StoredCard);
    return { cardId };
  },
  async status(cardId) {
    const card = await loadCard(cardId);
    return { status: card.status, last4: card.last4 };
  },
  async details(cardId) {
    const card = await loadCard(cardId);
    if (card.status !== 'delivered' && card.status !== 'activated')
      throw new ProviderError('rejected', 'validation', 'CARD_NOT_DELIVERED');
    return { number: `400000000000${card.last4}`, expMonth: '12', expYear: '2030', cvv: '123' };
  },
  async resend(cardId) {
    const card = await loadCard(cardId);
    if (card.status !== 'delivered' && card.status !== 'activated')
      throw new ProviderError('rejected', 'validation', 'CARD_NOT_DELIVERED');
  },
  async cancel(cardId) {
    const card = await loadCard(cardId);
    if (card.status === 'cancelled') return { refunded: true };
    if (card.status !== 'pending') throw new ProviderError('rejected', 'validation', 'ALREADY_DELIVERED');
    card.status = 'cancelled';
    await save(key('card', cardId), card);
    return { refunded: true };
  },
};

/** Test and fork controls: stand in for the Provider seeing a payment, delivering, or failing. */
export const mockControl = {
  async markPaid(invoiceId: string) {
    const inv = await loadInvoice(invoiceId);
    if (inv.state !== 'open') throw new ProviderError('rejected', 'validation', 'INVOICE_NOT_OPEN');
    inv.state = 'paid';
    await save(key('invoice', invoiceId), inv);
  },
  async failInvoice(invoiceId: string) {
    const inv = await loadInvoice(invoiceId);
    inv.state = 'failed';
    await save(key('invoice', invoiceId), inv);
  },
  async deliver(cardId: string, last4 = '4242') {
    const card = await loadCard(cardId);
    if (card.status !== 'pending') throw new ProviderError('rejected', 'validation', 'CARD_NOT_PENDING');
    card.status = 'delivered';
    card.last4 = last4;
    await save(key('card', cardId), card);
  },
  async failCard(cardId: string) {
    const card = await loadCard(cardId);
    card.status = 'failed';
    await save(key('card', cardId), card);
  },
  /** The top-up invoice is paid (the Provider has the money; not on the card yet). */
  async payTopup(topupId: string) {
    const t = await loadTopup(topupId);
    if (t.state !== 'open') throw new ProviderError('rejected', 'validation', 'TOPUP_NOT_OPEN');
    t.state = 'paid';
    await save(key('topup', topupId), t);
  },
  /** The face value is on the card. */
  async creditTopup(topupId: string) {
    const t = await loadTopup(topupId);
    if (t.state !== 'paid') throw new ProviderError('rejected', 'validation', 'TOPUP_NOT_PAID');
    t.state = 'credited';
    await save(key('topup', topupId), t);
  },
  async failTopup(topupId: string) {
    const t = await loadTopup(topupId);
    t.state = 'failed';
    await save(key('topup', topupId), t);
  },
};

// ------------------------------------------------------------------------------------- two-step mock (izipay shape)

/** The two-step mock's issue fee (izipay: 10 USD) and top-up fee rule (izipay: 250 bps plus 0.10 USD network). */
export const TWO_STEP_ISSUE_FEE_MICROS = 10_000_000n;
export const TWO_STEP_TOPUP_FEE_BPS = 250n;
export const TWO_STEP_NETWORK_FEE_MICROS = 100_000n;
/** What the two-step mock charges to land `faceMicros` on a card (smallest amount, izipay's rule). */
export const twoStepTopupCharge = (faceMicros: bigint) =>
  faceMicros +
  TWO_STEP_NETWORK_FEE_MICROS +
  ((faceMicros + TWO_STEP_NETWORK_FEE_MICROS) * TWO_STEP_TOPUP_FEE_BPS + 9_999n) / 10_000n;

type StoredTopup = {
  topupId: string;
  cardId: string;
  faceMicros: string;
  chargeMicros: string;
  payAddress: `0x${string}`;
  expiresAt: number;
  state: TopupInvoiceState;
};

async function loadTopup(topupId: string): Promise<StoredTopup> {
  const raw = await getRedis().get(key('topup', topupId));
  if (!raw) throw new ProviderError('rejected', 'validation', 'UNKNOWN_TOPUP');
  const t = JSON.parse(raw) as StoredTopup;
  if (t.state === 'open' && Date.now() >= t.expiresAt) t.state = 'expired';
  return t;
}

/**
 * A two-step mock Provider (faceValue 'topup', the izipay shape): the invoice pays the issue fee only, the card is
 * issued at 0 and its face value is a top-up invoice opened once the card exists. Shares the mock's Redis store, so
 * mockControl works on its invoices and cards; mockControl.payTopup / creditTopup move its top-ups.
 */
export const twoStepMockProvider: CardProvider = {
  ...mockProvider,
  faceValue: 'topup',
  async quote(productId, amountMicros) {
    const p = product(productId);
    inRange(p, amountMicros);
    const topupMicros = twoStepTopupCharge(amountMicros);
    const wholesaleMicros = TWO_STEP_ISSUE_FEE_MICROS + topupMicros;
    return {
      productId,
      amountMicros,
      wholesaleMicros,
      feeMicros: wholesaleMicros - amountMicros,
      etaSeconds: 90,
      legs: { issueMicros: TWO_STEP_ISSUE_FEE_MICROS, topupMicros },
    };
  },
  async createInvoice(req: InvoiceRequest) {
    const p = product(req.productId);
    inRange(p, req.amountMicros);
    const redis = getRedis();
    const existing = await redis.get(key('idem', 'invoice', req.idemKey));
    if (existing) return toInvoice(await loadInvoice(existing));
    const invoiceId = `inv_${crypto.randomUUID().replaceAll('-', '')}`;
    const inv: StoredInvoice = {
      invoiceId,
      productId: p.id,
      amountMicros: req.amountMicros.toString(),
      payAmount: (TWO_STEP_ISSUE_FEE_MICROS * 10n ** 12n).toString(),
      payAddress: `0x${sha256(invoiceId).slice(0, 40)}`,
      expiresAt: Date.now() + INVOICE_TTL_MS,
      state: 'open',
    };
    if (!(await redis.set(key('idem', 'invoice', req.idemKey), invoiceId, 'NX')))
      return toInvoice(await loadInvoice((await redis.get(key('idem', 'invoice', req.idemKey))) as string));
    await save(key('invoice', invoiceId), inv);
    return toInvoice(inv);
  },
  async topupInvoice(cardId, faceMicros, idemKey): Promise<TopupInvoice> {
    const card = await loadCard(cardId);
    if (card.status === 'cancelled' || card.status === 'failed')
      throw new ProviderError('rejected', 'validation', 'CARD_NOT_READY');
    const redis = getRedis();
    const prior = await redis.get(key('idem', 'topup', idemKey));
    const toTopup = (t: StoredTopup): TopupInvoice => ({
      invoiceId: t.topupId,
      payChain: BSC_CHAIN_ID,
      payToken: BSC_USDT,
      payAddress: t.payAddress,
      payAmount: BigInt(t.chargeMicros) * 10n ** 12n,
      payDecimals: BSC_USDT_DECIMALS,
      expiresAt: new Date(t.expiresAt),
      chargeMicros: BigInt(t.chargeMicros),
      onCardMicros: BigInt(t.faceMicros),
    });
    if (prior) return toTopup(await loadTopup(prior));
    const topupId = `ctopup_${crypto.randomUUID().replaceAll('-', '')}`;
    const t: StoredTopup = {
      topupId,
      cardId,
      faceMicros: faceMicros.toString(),
      chargeMicros: twoStepTopupCharge(faceMicros).toString(),
      payAddress: `0x${sha256(topupId).slice(0, 40)}`,
      expiresAt: Date.now() + INVOICE_TTL_MS,
      state: 'open',
    };
    if (!(await redis.set(key('idem', 'topup', idemKey), topupId, 'NX')))
      return toTopup(await loadTopup((await redis.get(key('idem', 'topup', idemKey))) as string));
    await save(key('topup', topupId), t);
    return toTopup(t);
  },
  async topupState(topupId) {
    return (await loadTopup(topupId)).state;
  },
};
