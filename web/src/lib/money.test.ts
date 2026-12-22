import { describe, expect, it } from 'vitest';
import {
  describeFee,
  eth,
  ethWithUsd,
  feeRows,
  feesAddUp,
  formatMicros,
  formatUnitsTrim,
  holdsLess,
  parseUsd,
  usd,
  usdg,
  weiToUsdMicros,
} from './money';

const fees = {
  cardMicros: '50000000',
  providerFeeMicros: '1250000',
  relayFeeMicros: '70000',
  kestrelFeeMicros: '1500000',
  totalMicros: '52820000',
};

describe('fee display', () => {
  it('formats micros with at least two decimals and keeps sub-cent digits', () => {
    expect(formatMicros('50000000')).toBe('50.00');
    expect(formatMicros('50040000')).toBe('50.04');
    expect(formatMicros('70001')).toBe('0.070001');
    expect(formatMicros('0')).toBe('0.00');
    expect(formatMicros('1234567890000')).toBe('1,234,567.89');
    expect(usd('1500000')).toBe('$1.50');
    expect(usdg(52_820_000n)).toBe('52.82 USDG');
  });

  it('rejects non-integer micros', () => {
    expect(() => formatMicros('1.5')).toThrow();
    expect(() => formatMicros('-1')).toThrow();
  });

  it('lists card, Provider fee, bridge fee, Kestrel fee, then the total', () => {
    const rows = feeRows(fees);
    expect(rows.map((r) => r.label)).toEqual([
      'Card amount',
      'Provider fee',
      'Bridge fee (Relay)',
      'Kestrel fee',
      'Total',
    ]);
    expect(rows.at(-1)).toMatchObject({ total: true, micros: 52_820_000n });
  });

  it('checks that the lines add up to the total', () => {
    expect(feesAddUp(fees)).toBe(true);
    expect(feesAddUp({ ...fees, totalMicros: '52820001' })).toBe(false);
  });

  // what the API sends for the first payment of a two-step card (app card-topup.test.ts): 10 to issue, 0.04 bridge fee
  const issue = {
    cardMicros: '50000000',
    providerFeeMicros: '10000000',
    relayFeeMicros: '40000',
    kestrelFeeMicros: '0',
    totalMicros: '10040000',
  };

  it('leaves the card amount out of the first payment of a two-step card, and still refuses a wrong total', () => {
    expect(feesAddUp(issue, true)).toBe(true);
    expect(feesAddUp({ ...issue, totalMicros: '10040001' }, true)).toBe(false);
    expect(feesAddUp({ ...issue, totalMicros: '60040000' }, true)).toBe(false);
    expect(feesAddUp(issue)).toBe(false);
  });

  it('accepts a route that costs slightly less than the invoice, and nothing above the lines', () => {
    const cheap = { ...issue, relayFeeMicros: '0' };
    const lines = feeRows(cheap, true)
      .filter((r) => !r.total && !r.later)
      .reduce((a, r) => a + r.micros, 0n);
    expect(feesAddUp({ ...cheap, totalMicros: (lines - lines / 200n).toString() }, true)).toBe(true);
    expect(feesAddUp({ ...cheap, totalMicros: (lines - lines / 50n).toString() }, true)).toBe(false);
    expect(feesAddUp({ ...cheap, totalMicros: (lines + 1n).toString() }, true)).toBe(false);
    const withFee = { ...cheap, relayFeeMicros: '40000' };
    expect(feesAddUp({ ...withFee, totalMicros: lines.toString() }, true)).toBe(false);
  });

  it('shows the card amount of a two-step card after the total, as part of the second payment', () => {
    expect(feeRows(issue, true).map((r) => [r.label, r.total === true, r.later === true])).toEqual([
      ['Provider fee', false, false],
      ['Bridge fee (Relay)', false, false],
      ['Kestrel fee', false, false],
      ['Total of this payment', true, false],
      ['Card amount, paid in the second payment', false, true],
    ]);
  });

  it('describes catalogue fees plainly', () => {
    expect(describeFee(250, '0')).toBe('2.5%');
    expect(describeFee(300, '1000000')).toBe('3% + $1.00');
    expect(describeFee(0, '500000')).toBe('$0.50');
    expect(describeFee(0, '0')).toBe('No fee');
  });

  it('parses USD amounts with at most two decimals', () => {
    expect(parseUsd('50')).toBe(50_000_000n);
    expect(parseUsd(' 50.5 ')).toBe(50_500_000n);
    expect(parseUsd('50.25')).toBe(50_250_000n);
    expect(parseUsd('50.255')).toBeNull();
    expect(parseUsd('-5')).toBeNull();
    expect(parseUsd('')).toBeNull();
    expect(parseUsd('1e3')).toBeNull();
  });
});

describe('a wallet that holds too little', () => {
  it('is short below the amount, not at it', () => {
    expect(holdsLess(52_169_999n, 52_170_000n)).toBe(true);
    expect(holdsLess(52_170_000n, 52_170_000n)).toBe(false);
    expect(holdsLess(0n, 1n)).toBe(true);
  });

  it('does not block a payment whose amount or balance is not known yet', () => {
    expect(holdsLess(undefined, 52_170_000n)).toBe(false);
    expect(holdsLess(1n, undefined)).toBe(false);
  });
});

describe('ETH display', () => {
  it('shows ETH with up to 6 decimals and the USD estimate next to it', () => {
    expect(eth(20_500_000_000_000_000n)).toBe('0.0205 ETH');
    expect(eth(10n ** 18n)).toBe('1 ETH');
    expect(eth(1n)).toBe('0 ETH');
    // 0.0205 ETH at 2,500.00000000 USD
    expect(weiToUsdMicros(20_500_000_000_000_000n, 250_000_000_000n)).toBe(51_250_000n);
    expect(ethWithUsd(20_500_000_000_000_000n, '250000000000')).toBe('0.0205 ETH (about $51.25)');
    expect(ethWithUsd(20_500_000_000_000_000n)).toBe('0.0205 ETH');
  });

  it('formats 18-decimal stablecoins', () => {
    expect(formatUnitsTrim(50_050_000_000_000_000_000n, 18)).toBe('50.05');
    expect(formatUnitsTrim(50_050_000n, 6)).toBe('50.05');
  });
});
