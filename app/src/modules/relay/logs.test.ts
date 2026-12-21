import { describe, expect, test } from 'bun:test';
import { getLogsPrivateFirst } from './logs';

// The payment search asks the private RPC_URLS entries first (they keep history the public RPC drops), then the pool.

const q = { address: '0x4cd00e387622c35bddb9b4c962c136462338bc31', topics: [], fromBlock: 1n, toBlock: 9n };
const rawLog = {
  address: '0x4cd00e387622c35bddb9b4c962c136462338bc31',
  topics: [],
  data: '0x',
  blockHash: `0x${'1'.repeat(64)}`, // not-a-key: block hash shape
  blockNumber: '0x5',
  logIndex: '0x2',
  transactionHash: `0x${'2'.repeat(64)}`, // not-a-key: tx hash shape
  transactionIndex: '0x0',
  removed: false,
};

function endpoint(name: string, calls: string[], answer: () => unknown) {
  return {
    request: async (a: { method: string }) => {
      calls.push(`${name}:${a.method}`);
      return answer();
    },
  };
}

describe('payment search eth_getLogs', () => {
  test('the first private endpoint that answers is used; the pool is not asked', async () => {
    const calls: string[] = [];
    const logs = await getLogsPrivateFirst(q, {
      privates: [endpoint('p1', calls, () => [rawLog])],
      pool: endpoint('pool', calls, () => []),
    });
    expect(calls).toEqual(['p1:eth_getLogs']);
    expect(logs[0]?.logIndex).toBe(2);
    expect(logs[0]?.blockNumber).toBe(5n);
  });
  test('a private endpoint that refuses the range is skipped, then the next, then the pool', async () => {
    const calls: string[] = [];
    const refuse = () => {
      throw new Error('eth_getLogs is limited to a 10 block range');
    };
    const logs = await getLogsPrivateFirst(q, {
      privates: [endpoint('p1', calls, refuse), endpoint('p2', calls, refuse)],
      pool: endpoint('pool', calls, () => [rawLog]),
    });
    expect(calls).toEqual(['p1:eth_getLogs', 'p2:eth_getLogs', 'pool:eth_getLogs']);
    expect(logs).toHaveLength(1);
  });
  test('no private endpoint: the pool answers; a pool failure reaches the caller', async () => {
    const calls: string[] = [];
    expect(await getLogsPrivateFirst(q, { privates: [], pool: endpoint('pool', calls, () => []) })).toEqual(
      [],
    );
    await expect(
      getLogsPrivateFirst(q, {
        privates: [],
        pool: endpoint('pool', calls, () => {
          throw new Error('down');
        }),
      }),
    ).rejects.toThrow('down');
  });
});
