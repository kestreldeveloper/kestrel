import { describe, expect, test } from 'bun:test';
import { decodeAbiParameters, decodeFunctionData, slice } from 'viem';
import { kernelAccountAbi } from './kernel';
import {
  EXEC_MODE_BATCH,
  EXEC_MODE_SINGLE,
  encodeExecute,
  hashChallenge,
  opFromJson,
  opToJson,
  userOpHash,
} from './userop';

const A = '0x00000000000000000000000000000000000000aa' as const;
const B = '0x00000000000000000000000000000000000000bb' as const;

describe('userop', () => {
  test('execute: single call is packed (to, value, data)', () => {
    const d = decodeFunctionData({
      abi: kernelAccountAbi,
      data: encodeExecute([{ to: A, value: 5n, data: '0x1234' }]),
    });
    expect(d.functionName).toBe('execute');
    const [mode, cd] = d.args as readonly [string, `0x${string}`];
    expect(mode).toBe(EXEC_MODE_SINGLE);
    expect(slice(cd, 0, 20).toLowerCase()).toBe(A);
    expect(BigInt(slice(cd, 20, 52))).toBe(5n);
    expect(slice(cd, 52)).toBe('0x1234');
  });

  test('execute: batch is abi-encoded Execution[]', () => {
    const d = decodeFunctionData({
      abi: kernelAccountAbi,
      data: encodeExecute([
        { to: A, value: 1n, data: '0x' },
        { to: B, value: 0n, data: '0xabcd' },
      ]),
    });
    const [mode, cd] = d.args as readonly [string, `0x${string}`];
    expect(mode).toBe(EXEC_MODE_BATCH);
    const [execs] = decodeAbiParameters(
      [
        {
          type: 'tuple[]',
          components: [
            { name: 'target', type: 'address' },
            { name: 'value', type: 'uint256' },
            { name: 'callData', type: 'bytes' },
          ],
        },
      ],
      cd,
    );
    expect(execs.length).toBe(2);
    expect(execs[1]?.callData).toBe('0xabcd');
    expect(() => encodeExecute([])).toThrow();
  });

  test('hash, challenge and JSON round trip', () => {
    const op = {
      sender: A,
      nonce: 3n,
      callData: '0x' as const,
      callGasLimit: 1n,
      verificationGasLimit: 2n,
      preVerificationGas: 3n,
      maxFeePerGas: 4n,
      maxPriorityFeePerGas: 5n,
    };
    const h = userOpHash(op, 4663);
    expect(h).toMatch(/^0x[0-9a-f]{64}$/);
    expect(userOpHash(op, 999)).not.toBe(h);
    expect(Buffer.from(hashChallenge(h), 'base64url').toString('hex')).toBe(h.slice(2));
    expect(opFromJson(opToJson(op))).toEqual(op);
  });
});
