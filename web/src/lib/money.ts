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

export type FeeRow = { key: keyof Fees; label: string; micros: bigint; total?: boolean };

/** The lines shown before signing, in order, with the total last. */
export function feeRows(f: Fees): FeeRow[] {
  return [
    { key: 'cardMicros', label: 'Card amount', micros: toMicros(f.cardMicros) },
    { key: 'providerFeeMicros', label: 'Provider fee', micros: toMicros(f.providerFeeMicros) },
    { key: 'relayFeeMicros', label: 'Bridge fee (Relay)', micros: toMicros(f.relayFeeMicros) },
    { key: 'kestrelFeeMicros', label: 'Kestrel fee', micros: toMicros(f.kestrelFeeMicros) },
    { key: 'totalMicros', label: 'Total', micros: toMicros(f.totalMicros), total: true },
  ];
}

/** True when card + Provider fee + bridge fee + Kestrel fee add up to the total the API sent. */
export function feesAddUp(f: Fees): boolean {
  const rows = feeRows(f);
  const sum = rows.filter((r) => !r.total).reduce((a, r) => a + r.micros, 0n);
  return sum === toMicros(f.totalMicros);
}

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
