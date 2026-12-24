import { config } from '../../config';
import { decimalToUnits, microsToDecimal, record } from './domain';
import { assertWritesAllowed, httpSettings, providerRequest } from './http';
import { alertDayFull, cardNotSent, countCard, type DailySettings, holdCards } from './izipay-daily';
import {
  ident,
  normalizeCard,
  normalizeInvoice,
  PAY_CURRENCY_BSC,
  type SupplierFee,
  str,
  supplierFeeFromResponse,
  supplierFeeOf,
  topupFor,
} from './izipay-domain';
import { BSC_CHAIN_ID, BSC_USDT } from './mock';
import {
  type CardDetails,
  type CardProvider,
  type CardStatus,
  type Invoice,
  type InvoiceState,
  type Product,
  ProviderError,
  type TopupInvoice,
  type TopupInvoiceState,
} from './types';

// D7: the live Provider is izipay, ported from the earlier card project's cards/adapter.ts and cards/provider.ts (same
// izipay account). Rules kept from Kestrel's live stub: invoice, issue and cancel call assertWritesAllowed() before
// any I/O, and an answer that says a card or top-up was funded from the izipay balance is refused (Kestrel never pays
// from a balance; the izipay balance stays 0).
//
// How izipay maps onto Kestrel's interface:
//   createInvoice -> POST /cards/issue {cardholder_email (the recipient), card_type, client_card_ref = order id,
//                    pay_currency usdtbsc}: izipay answers pending_payment with a per-card USDT invoice on BNB Chain.
//                    Kestrel's invoice id IS the izipay card id (every later read is GET /cards/{id}).
//   invoiceState  -> GET /cards/{id} issue_status (pending_payment open, paid_pending_issue or issued paid).
//   issue         -> no call that moves money: izipay issues on payment; checks the card exists and its
//                    client_card_ref is this order (paid but not made yet: not_sent, asked again later).
//   status        -> GET /cards/{id} (issued -> delivered with last 4).
//   resend, cancel-> izipay has no such calls; both refuse (cancel after issue: ALREADY_DELIVERED).
// The issue invoice pays izipay's issue fee only. The card's face value is a SECOND izipay invoice (a top-up), which
// izipay accepts only once the card is issued (409 CARD_NOT_READY before): faceValue 'topup'. The order path pays it
// as a second payment the buyer signs (checkout/card-topup.ts): topupInvoice opens it, topupState follows it.

/** izipay card types Kestrel can sell (sandbox 2026-12-09); mastercard_applepay is closed, kept as an option. */
const CARD_TYPES: Record<string, { network: 'visa' | 'mastercard'; applePay: boolean }> = {
  mastercard_online: { network: 'mastercard', applePay: false },
  visa_online: { network: 'visa', applePay: false },
  mastercard_5556: { network: 'mastercard', applePay: false },
  mastercard_537882: { network: 'mastercard', applePay: false },
  mastercard_532604: { network: 'mastercard', applePay: false },
  mastercard_applepay: { network: 'mastercard', applePay: true },
};
const DEFAULT_TYPES = ['mastercard_online', 'visa_online'];
/** izipay's smallest top-up. */
export const IZIPAY_MIN_TOPUP_MICROS = 5_000_000n;
/** Kestrel pays izipay invoices on BNB Chain only (D6); izipay's network fee there is 0.10 USD. */
const NETWORK = 'bsc';
const BSC_USDT_DECIMALS = 18;
const RULES =
  'Virtual prepaid card for online use. Bank fees on card activity come from the card balance ' +
  '(cross-border 1 to 2%, 0.30 USD on purchases under 50 USD, 0.40 USD non-USD, 0.20 USD per 3-D Secure check).';
/** Not stated by izipay; read on the first live card (Visa issued 2026-12, expires 12/28). Not confirmed for Mastercard. */
const EXPIRY_MONTHS = 24;

const EMAIL = /^[^\s@,]{1,64}@[^\s@,]{1,190}$/;

/** Injectable for tests. */
export const izipaySettings = {
  cardTypes: (): string[] => (config.IZIPAY_CARD_TYPES.length ? config.IZIPAY_CARD_TYPES : DEFAULT_TYPES),
  issueFeeMicros: (): bigint => config.IZIPAY_ISSUE_FEE_MICROS,
  topupFeeBps: (): number => config.IZIPAY_TOPUP_FEE_BPS,
  maxCardMicros: (): bigint => config.IZIPAY_MAX_CARD_MICROS,
  daily: (): DailySettings => ({
    scope: `${httpSettings.apiKey().startsWith('izpk_test_') ? 'sandbox' : 'live'}:${config.IZIPAY_ACCOUNT_REF}`,
    limit: config.IZIPAY_DAILY_CARD_LIMIT,
    netPct: config.IZIPAY_DAILY_SHARE_NET_PCT,
    net48Pct: config.IZIPAY_DAILY_SHARE_NET48_PCT,
    paidOrgPct: config.IZIPAY_DAILY_SHARE_PAID_ORG_PCT,
    paidReservePct: config.IZIPAY_DAILY_PAID_RESERVE_PCT,
  }),
};

function product(productId: string): Product {
  const info = CARD_TYPES[productId];
  if (!info || !izipaySettings.cardTypes().includes(productId))
    throw new ProviderError('rejected', 'validation', 'UNKNOWN_PRODUCT');
  const issue = izipaySettings.issueFeeMicros();
  const loadFlat = supplierFeeOf(0n, 0, NETWORK).networkFeeMicros;
  return {
    id: productId,
    network: info.network,
    region: 'GLOBAL',
    minUsdMicros: IZIPAY_MIN_TOPUP_MICROS,
    maxUsdMicros: izipaySettings.maxCardMicros(),
    feeBps: izipaySettings.topupFeeBps(),
    // the issue fee plus izipay's BNB Chain network fee; quote() gives the exact cent-rounded total
    feeFlatMicros: issue + loadFlat,
    loadFeeFlatMicros: loadFlat,
    applePay: info.applePay,
    expiryMonths: EXPIRY_MONTHS,
    rules: RULES,
  };
}

function cardPath(cardId: string): string {
  if (!ident(cardId)) throw new ProviderError('not_sent', 'validation', 'BAD_CARD_ID');
  return `/cards/${cardId}`;
}

/** An answer that says the card or top-up was paid from the izipay balance. */
export const FUNDED_FROM_BALANCE = 'FUNDED_FROM_BALANCE';
export class BalanceFundedError extends ProviderError {
  constructor(public readonly providerRef: string | null) {
    super('unknown', 'invalid_response', FUNDED_FROM_BALANCE);
    this.name = 'BalanceFundedError';
  }
}
/**
 * izipay must never pay a card or top-up from the izipay account balance. An answer to OPENING one that says so (a
 * later read may say it of one its invoice paid, see izipayTopupInvoiceState), or a FIRST answer
 * (not an idempotent replay) that is already paid, issued or credited with no invoice, is refused. Unlike the earlier
 * project this holds for sandbox keys too: Kestrel never asks izipay for pay_currency "balance".
 */
function refuseBalanceFunded(data: Record<string, unknown>, paidWithoutInvoice: boolean): void {
  const fundedFrom = str(data.funded_from)?.toLowerCase();
  if (fundedFrom === 'balance' || (paidWithoutInvoice && data.duplicate !== true))
    throw new BalanceFundedError(ident(data.card_id ?? data.topup_id ?? data.id));
}

async function readCard(cardId: string) {
  const data = record(await providerRequest('GET', cardPath(cardId)));
  const card = normalizeCard(data);
  if (card.cardId !== null && card.cardId !== cardId)
    throw new ProviderError('unknown', 'invalid_response', 'CARD_ID_MISMATCH');
  return { data, card };
}

/** The quote and the invoice-limit check share one figure: what izipay charges to put `amountMicros` on a card. */
function costOf(amountMicros: bigint) {
  const topup = topupFor(amountMicros, izipaySettings.topupFeeBps(), NETWORK);
  return { issue: izipaySettings.issueFeeMicros(), topup };
}

export const izipayProvider: CardProvider = {
  kind: 'live',
  faceValue: 'topup',
  issueReadsOnly: true,
  async catalog() {
    return izipaySettings.cardTypes().flatMap((t) => (CARD_TYPES[t] ? [product(t)] : []));
  },
  async quote(productId, amountMicros) {
    const p = product(productId);
    if (amountMicros < p.minUsdMicros || amountMicros > p.maxUsdMicros)
      throw new ProviderError('rejected', 'validation', 'AMOUNT_OUT_OF_RANGE');
    const c = costOf(amountMicros);
    const wholesaleMicros = c.issue + c.topup;
    return {
      productId,
      amountMicros,
      wholesaleMicros,
      feeMicros: wholesaleMicros - amountMicros,
      // izipay issues 30 to 90 s after the invoice is paid
      etaSeconds: 90,
      legs: { issueMicros: c.issue, topupMicros: c.topup },
    };
  },
  async holdIssues(idemKeys, client) {
    assertWritesAllowed();
    return holdCards(idemKeys, izipaySettings.daily(), client);
  },
  async createInvoice(req) {
    assertWritesAllowed();
    product(req.productId);
    if (!ident(req.idemKey)) throw new ProviderError('not_sent', 'validation', 'BAD_IDEM_KEY');
    // the recipient is the cardholder: izipay sends the card's online-payment codes straight to them
    const email = req.recipientEmail.trim().toLowerCase();
    if (!EMAIL.test(email)) throw new ProviderError('not_sent', 'validation', 'BAD_EMAIL');
    const daily = izipaySettings.daily();
    await countCard(req.idemKey, daily, Date.now(), req.client);
    const data = record(
      await providerRequest(
        'POST',
        '/cards/issue',
        JSON.stringify({
          cardholder_email: email,
          card_type: req.productId,
          client_card_ref: req.idemKey,
          pay_currency: PAY_CURRENCY_BSC,
        }),
        req.idemKey,
      ).catch(async (e: unknown) => {
        // only a request that never left this server gives its slot back; a failed give-back just keeps it counted
        if (e instanceof ProviderError && e.outcome === 'not_sent')
          await cardNotSent(req.idemKey, daily).catch(() => undefined);
        if (e instanceof ProviderError && e.code === 'DAILY_LIMIT_REACHED') alertDayFull(daily);
        throw e;
      }),
    );
    const card = normalizeCard(data);
    if (!card.cardId) throw new ProviderError('unknown', 'invalid_response');
    if (card.clientRef !== null && card.clientRef !== req.idemKey)
      throw new ProviderError('unknown', 'invalid_response', 'CARD_REF_MISMATCH');
    refuseBalanceFunded(data, card.issue === 'issued' || card.issue === 'paid');
    // izipay reads some type names as another card: never let a buyer pay for a brand they did not pick
    const brand = str(data.brand)?.toLowerCase();
    if (brand && brand !== CARD_TYPES[req.productId]?.network)
      throw new ProviderError('rejected', 'validation', 'WRONG_CARD_BRAND');
    const inv = normalizeInvoice(data);
    // no invoice, or one with no expiry, is never shown as payable
    if (!inv?.expiresAt) throw new ProviderError('unknown', 'invalid_response', 'NO_INVOICE');
    const payMicros = decimalToUnits(inv.payAmount, 6);
    // the issue invoice may not ask more than the issue fee plus izipay's network fee
    if (payMicros > izipaySettings.issueFeeMicros() + supplierFeeOf(0n, 0, NETWORK).networkFeeMicros)
      throw new ProviderError('rejected', 'validation', 'INVOICE_ABOVE_QUOTE');
    const invoice: Invoice = {
      invoiceId: card.cardId,
      payChain: BSC_CHAIN_ID,
      payToken: BSC_USDT,
      payAddress: inv.payAddress,
      payAmount: decimalToUnits(inv.payAmount, BSC_USDT_DECIMALS),
      payDecimals: BSC_USDT_DECIMALS,
      expiresAt: inv.expiresAt,
    };
    return invoice;
  },
  async invoiceState(invoiceId): Promise<InvoiceState> {
    const { data, card } = await readCard(invoiceId);
    if (card.issue === 'issued' || card.issue === 'paid') return 'paid';
    if (card.issue === 'failed') return 'failed';
    if (card.issue === 'expired') return 'expired';
    if (card.issue === 'pending_payment') {
      const inv = normalizeInvoice(data);
      const status = str(record(data.payment).status)?.toLowerCase();
      if (status === 'expired' || (inv?.expiresAt && inv.expiresAt.getTime() <= Date.now())) return 'expired';
      return 'open';
    }
    throw new ProviderError('unknown', 'invalid_response', 'UNKNOWN_ISSUE_STATUS');
  },
  async issue(invoiceId, idemKey) {
    assertWritesAllowed();
    const { card } = await readCard(invoiceId);
    if (card.clientRef !== null && card.clientRef !== idemKey)
      throw new ProviderError('rejected', 'validation', 'CARD_REF_MISMATCH');
    if (card.issue === 'issued') return { cardId: invoiceId };
    // paid_pending_issue: izipay has the payment and is still making the card (30 to 90 s, and it can still fail). This
    // was only a read, so it costs no attempt: the order stays `paid`, the sweep looks again, and one that never gets
    // its card raises the stuck-order alert (settlement/reconcile.ts).
    if (card.issue === 'paid') throw new ProviderError('not_sent', 'unavailable', 'NOT_ISSUED_YET');
    if (card.issue === 'failed') throw new ProviderError('rejected', 'validation', 'ISSUE_FAILED');
    if (card.issue === 'pending_payment' || card.issue === 'expired')
      throw new ProviderError('rejected', 'validation', 'INVOICE_NOT_PAID');
    throw new ProviderError('unknown', 'invalid_response', 'UNKNOWN_ISSUE_STATUS');
  },
  async status(cardId) {
    const { card } = await readCard(cardId);
    const status: CardStatus =
      card.issue === 'issued' ? 'delivered' : card.issue === 'failed' ? 'failed' : 'pending';
    return { status, last4: card.last4 };
  },
  details: (cardId) => izipayCardDetails(cardId),
  async resend() {
    // izipay has no resend: codes go to the cardholder email (the recipient)
    throw new ProviderError('not_sent', 'validation', 'RESEND_UNSUPPORTED');
  },
  async cancel(cardId) {
    assertWritesAllowed();
    const { card } = await readCard(cardId);
    if (card.issue === 'issued') throw new ProviderError('rejected', 'validation', 'ALREADY_DELIVERED');
    // izipay refunds a failed issue itself, but not to the buyer: never claimed as a refund here
    if (card.issue === 'failed') return { refunded: false };
    throw new ProviderError('rejected', 'validation', 'CANCEL_UNSUPPORTED');
  },
  /**
   * The second payment: a top-up of the issued card for the smallest whole-cent amount that lands `faceMicros` on it
   * under izipay's fee rule (the same figure quote() charged). Only a payable USDT invoice on BNB Chain is returned;
   * anything already credited or with no invoice is refused (izipayTopup), and less on the card than the face value
   * is refused before anything is payable.
   */
  async topupInvoice(cardId, faceMicros, idemKey): Promise<TopupInvoice> {
    const chargeMicros = costOf(faceMicros).topup;
    const r = await izipayTopup(cardId, chargeMicros, idemKey);
    if (r.state !== 'pending' || !r.invoice)
      throw new ProviderError('unknown', 'invalid_response', 'TOPUP_NOT_PAYABLE');
    const onCardMicros =
      r.supplier?.onCardMicros ??
      supplierFeeOf(chargeMicros, izipaySettings.topupFeeBps(), NETWORK).onCardMicros;
    if (onCardMicros < faceMicros)
      throw new ProviderError('rejected', 'validation', 'TOPUP_WORSE_THAN_QUOTE');
    return { ...r.invoice, chargeMicros, onCardMicros };
  },
  async topupState(topupId) {
    return izipayTopupInvoiceState(topupId);
  },
};

// ------------------------------------------------------------------------------------------------ izipay-only calls

export type TopupState = 'credited' | 'pending' | 'rejected';
const TOPUP_STATES: Record<string, TopupState> = {
  completed: 'credited',
  credited: 'credited',
  success: 'credited',
  pending: 'pending',
  pending_payment: 'pending',
  processing: 'pending',
  failed: 'rejected',
  expired: 'rejected',
  rejected: 'rejected',
};

/**
 * Puts the face value on an issued card: POST /cards/{id}/topup with a USDT invoice on BNB Chain (never the izipay
 * balance). The order path calls it through izipayProvider.topupInvoice. Same idempotency key on a replay of an
 * unknown answer.
 */
export async function izipayTopup(
  cardId: string,
  amountMicros: bigint,
  idemKey: string,
): Promise<{ topupId: string; state: TopupState; invoice?: Invoice; supplier?: SupplierFee }> {
  assertWritesAllowed();
  if (amountMicros < IZIPAY_MIN_TOPUP_MICROS)
    throw new ProviderError('not_sent', 'validation', 'BELOW_MINIMUM');
  const data = record(
    await providerRequest(
      'POST',
      `${cardPath(cardId)}/topup`,
      JSON.stringify({
        amount: microsToDecimal(amountMicros),
        pay_currency: PAY_CURRENCY_BSC,
        network: NETWORK,
      }),
      idemKey,
    ),
  );
  const topupId = ident(data.topup_id ?? data.id);
  if (!topupId) throw new ProviderError('unknown', 'invalid_response');
  const state = TOPUP_STATES[str(data.status)?.toLowerCase() ?? ''] ?? 'pending';
  refuseBalanceFunded(data, state === 'credited');
  const supplier = supplierFeeFromResponse(data) ?? undefined;
  // quote equals execution: less on the card than izipay's own rule gives is refused before anything is payable
  if (
    supplier &&
    supplier.onCardMicros < supplierFeeOf(amountMicros, izipaySettings.topupFeeBps(), NETWORK).onCardMicros
  )
    throw new ProviderError('rejected', 'validation', 'TOPUP_WORSE_THAN_QUOTE');
  let invoice: Invoice | undefined;
  if (state === 'pending') {
    const inv = normalizeInvoice(data);
    if (!inv?.expiresAt) throw new ProviderError('unknown', 'invalid_response', 'NO_INVOICE');
    if (decimalToUnits(inv.payAmount, 6) > amountMicros)
      throw new ProviderError('rejected', 'validation', 'INVOICE_ABOVE_QUOTE');
    invoice = {
      invoiceId: topupId,
      payChain: BSC_CHAIN_ID,
      payToken: BSC_USDT,
      payAddress: inv.payAddress,
      payAmount: decimalToUnits(inv.payAmount, BSC_USDT_DECIMALS),
      payDecimals: BSC_USDT_DECIMALS,
      expiresAt: inv.expiresAt,
    };
  }
  return { topupId, state, ...(invoice ? { invoice } : {}), ...(supplier ? { supplier } : {}) };
}

/**
 * izipay top-up status (GET /topups/{id}) as an invoice of the order path: paid is not yet on the card. A top-up paid by
 * its crypto invoice also reads funded_from "balance" once credited (first live card, 2026-12-22: izipay books the
 * payment to the account, then moves it to the card), so that field says nothing here. The proof that the buyer paid is
 * the order's own landed and bridged payment (orders/advance.ts); opening a top-up still refuses it (izipayTopup).
 */
const TOPUP_INVOICE_STATES: Record<string, TopupInvoiceState> = {
  completed: 'credited',
  credited: 'credited',
  success: 'credited',
  paid: 'paid',
  paid_pending_credit: 'paid',
  pending: 'open',
  pending_payment: 'open',
  waiting: 'open',
  processing: 'paid',
  expired: 'expired',
  failed: 'failed',
  rejected: 'failed',
  refunded: 'failed',
};

export async function izipayTopupInvoiceState(topupId: string): Promise<TopupInvoiceState> {
  if (!ident(topupId)) throw new ProviderError('not_sent', 'validation', 'BAD_TOPUP_ID');
  const data = record(await providerRequest('GET', `/topups/${topupId}`));
  const id = ident(data.topup_id ?? data.id);
  if (id !== null && id !== topupId)
    throw new ProviderError('unknown', 'invalid_response', 'TOPUP_ID_MISMATCH');
  const state = TOPUP_INVOICE_STATES[str(data.status)?.toLowerCase() ?? ''];
  if (!state) throw new ProviderError('unknown', 'invalid_response', 'UNKNOWN_TOPUP_STATUS');
  return state;
}

export async function izipayTopupState(topupId: string): Promise<TopupState | 'unknown'> {
  if (!ident(topupId)) throw new ProviderError('not_sent', 'validation', 'BAD_TOPUP_ID');
  const data = record(await providerRequest('GET', `/topups/${topupId}`));
  return TOPUP_STATES[str(data.status)?.toLowerCase() ?? ''] ?? 'unknown';
}

/**
 * GET /cards/{id}?live=1 (izipay sandbox 2026-12-09: card {number, cvv, exp_month, exp_year, exp "MM/YY"}). Relayed
 * in memory only, to the recipient's private link (delivery module): never stored, cached or logged.
 */
export async function izipayCardDetails(cardId: string): Promise<CardDetails> {
  const card = record(record(await providerRequest('GET', `${cardPath(cardId)}?live=1`)).card);
  const digits = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
  const number = digits(card.number).replace(/[\s-]/g, '');
  const cvv = digits(card.cvv);
  const [mm = '', yy = ''] = digits(card.exp).split('/');
  const expMonth = (digits(card.exp_month) || mm).padStart(2, '0');
  let expYear = digits(card.exp_year) || yy;
  if (/^\d{2}$/.test(expYear)) expYear = `20${expYear}`;
  if (
    !/^\d{12,19}$/.test(number) ||
    !/^\d{3,4}$/.test(cvv) ||
    !/^(0[1-9]|1[0-2])$/.test(expMonth) ||
    !/^\d{4}$/.test(expYear)
  )
    throw new ProviderError('unknown', 'invalid_response');
  return { number, expMonth, expYear, cvv };
}

/** izipay account balance (GET /balance): must stay 0, Kestrel never pays from it. Read only. */
export const izipayBalance = () => providerRequest('GET', '/balance');
/** First page of cards (GET /cards), read only. */
export const izipayCards = () => providerRequest('GET', '/cards?page=1&limit=20');
