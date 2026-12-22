// Money display. Every amount from the API is USD (or USDG, priced at 1 USD) in micros (6 decimals) as a string.

export const MICROS = 1_000_000n;

export function toMicros(v: string | bigint): bigint {
  if (typeof v === 'bigint') return v;
  if (!/^\d+$/.test(v)) throw new Error(`not a micros amount: ${v}`);
  return BigInt(v);
}

/** 50040000 -> "50.04"; keeps up to 6 decimals but never fewer than 2. */
export function formatMicros(v: string | bigint, opts: { minDecimals?: number } = {}): string {
  const m = toMicros(v);
  const whole = m / MICROS;
  let frac = (m % MICROS).toString().padStart(6, '0').replace(/0+$/, '');
  const min = opts.minDecimals ?? 2;
  if (frac.length < min) frac = frac.padEnd(min, '0');
  const w = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return frac ? `${w}.${frac}` : w;
}

export const usd = (v: string | bigint) => `$${formatMicros(v)}`;
export const usdg = (v: string | bigint) => `${formatMicros(v)} USDG`;

/** "50" or "50.5" or "50.25" -> micros; null when the text is not a USD amount with at most 2 decimals. */
export function parseUsd(s: string): bigint | null {
  const t = s.trim();
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(t)) return null;
  const [w = '0', f = ''] = t.split('.');
  return BigInt(w) * MICROS + BigInt(f.padEnd(6, '0'));
}

/** Catalogue fee as written on a product: "2.5%", "$1.00", "2.5% + $1.00" or "No fee". */
export function describeFee(feeBps: number, feeFlatMicros: string): string {
  const parts: string[] = [];
  if (feeBps > 0) parts.push(`${(feeBps / 100).toFixed(2).replace(/\.?0+$/, '')}%`);
  if (toMicros(feeFlatMicros) > 0n) parts.push(usd(feeFlatMicros));
  return parts.length ? parts.join(' + ') : 'No fee';
}

export type Fees = {
  cardMicros: string;
  providerFeeMicros: string;
  relayFeeMicros: string;
  kestrelFeeMicros: string;
  totalMicros: string;
};

export type FeeRow = {
  key: keyof Fees;
  label: string;
  micros: bigint;
  total?: boolean;
  /** Shown for information: paid by another payment, so not part of this total. */
  later?: boolean;
};

/**
 * The lines shown before signing, in order. With `cardLater` (the first payment of a two-step card, `topupRequired`)
 * this payment only issues the card: its amount is paid by the second payment, so it follows the total, outside the sum.
 */
export function feeRows(f: Fees, cardLater = false): FeeRow[] {
  const fees: FeeRow[] = [
    { key: 'providerFeeMicros', label: 'Provider fee', micros: toMicros(f.providerFeeMicros) },
    { key: 'relayFeeMicros', label: 'Bridge fee (Relay)', micros: toMicros(f.relayFeeMicros) },
    { key: 'kestrelFeeMicros', label: 'Kestrel fee', micros: toMicros(f.kestrelFeeMicros) },
  ];
  const card = toMicros(f.cardMicros);
  const total = toMicros(f.totalMicros);
  if (cardLater)
    return [
      ...fees,
      { key: 'totalMicros', label: 'Total of this payment', micros: total, total: true },
      { key: 'cardMicros', label: 'Card amount, paid in the second payment', micros: card, later: true },
    ];
  return [
    { key: 'cardMicros', label: 'Card amount', micros: card },
    ...fees,
    { key: 'totalMicros', label: 'Total', micros: total, total: true },
  ];
}

/**
 * True when the lines this payment covers add up to the total the API sent. The bridge fee line cannot go below zero, so
 * when the route costs slightly less than the invoice (ETH priced a little differently by Relay) the lines come to a
 * little more than the total: the buyer pays less than shown, by at most 1%. A total above the lines never passes.
 */
export function feesAddUp(f: Fees, cardLater = false): boolean {
  const sum = feeRows(f, cardLater)
    .filter((r) => !r.total && !r.later)
    .reduce((a, r) => a + r.micros, 0n);
  const total = toMicros(f.totalMicros);
  if (sum === total) return true;
  return toMicros(f.relayFeeMicros) === 0n && total < sum && (sum - total) * 100n <= sum;
}

/** The wallet holds less than the payment takes. False while either figure is unknown: the wallet then decides. */
export const holdsLess = (balance: bigint | undefined, total: bigint | undefined): boolean =>
  balance !== undefined && total !== undefined && balance < total;

export const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Base units -> decimal text, trimmed to `maxDecimals` (rounded down), at least `minDecimals`. */
export function formatUnitsTrim(
  v: string | bigint,
  decimals: number,
  maxDecimals = 6,
  minDecimals = 2,
): string {
  const n = toMicros(v);
  const base = 10n ** BigInt(decimals);
  const whole = (n / base).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  let frac = (n % base).toString().padStart(decimals, '0').slice(0, maxDecimals).replace(/0+$/, '');
  if (frac.length < minDecimals) frac = frac.padEnd(minDecimals, '0');
  return frac ? `${whole}.${frac}` : whole;
}

export const eth = (wei: string | bigint) => `${formatUnitsTrim(wei, 18, 6, 0)} ETH`;

/** USD micros worth of `wei` at an 8-decimal ETH/USD price (rounded down). */
export function weiToUsdMicros(wei: string | bigint, price8: string | bigint): bigint {
  return (toMicros(wei) * toMicros(price8)) / 10n ** 20n;
}

/** "0.0205 ETH (about $51.25)" when a price is known, else just the ETH amount. */
export function ethWithUsd(wei: string | bigint, price8?: string): string {
  return price8 ? `${eth(wei)} (about ${usd(weiToUsdMicros(wei, price8))})` : eth(wei);
}
