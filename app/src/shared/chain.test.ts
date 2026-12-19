import { expect, test } from 'bun:test';
import { ANVIL, chainById, ROBINHOOD, ROBINHOOD_TESTNET, UnknownChain } from './chain';

test('chainById knows 4663 46630 31337', () => {
  expect(chainById(4663)).toBe(ROBINHOOD);
  expect(chainById(46630)).toBe(ROBINHOOD_TESTNET);
  expect(chainById(31337)).toBe(ANVIL);
  expect(ROBINHOOD.nativeCurrency).toEqual({ name: 'Ether', symbol: 'ETH', decimals: 18 });
});

test('chainById throws UnknownChain for anything else', () => {
  expect(() => chainById(999)).toThrow(UnknownChain);
  expect(() => chainById(1)).toThrow(UnknownChain);
});
