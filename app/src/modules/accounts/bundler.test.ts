import { afterEach, describe, expect, test } from 'bun:test';
import { Writable } from 'node:stream';
import pino from 'pino';
import { logger } from '../../lib/logger';
import { altoBundler, NotSponsoredError, pimlicoBundler, redactUrl, setBundlerFetch } from './bundler';

const KEY = 'pim_SuperSecretKey1234567890abcdef';
const URL_WITH_KEY = `https://api.pimlico.io/v2/4663/rpc?apikey=${KEY}`;
const op = {
  sender: '0x00000000000000000000000000000000000000aa',
  nonce: 0n,
  callData: '0x',
  callGasLimit: 1n,
  verificationGasLimit: 1n,
  preVerificationGas: 1n,
  maxFeePerGas: 1n,
  maxPriorityFeePerGas: 1n,
} as const;

afterEach(() => setBundlerFetch(undefined));

const rpcResult = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));

describe('bundler', () => {
  test('key redacted in thrown errors and logger output', async () => {
    expect(redactUrl(URL_WITH_KEY)).not.toContain(KEY);
    const lines: string[] = [];
    const sink = pino(
      { level: 'trace' },
      new Writable({
        write: (c, _e, cb) => {
          lines.push(String(c));
          cb();
        },
      }),
    );
    const warn = logger.warn.bind(logger);
    (logger as unknown as { warn: typeof logger.warn }).warn = sink.warn.bind(sink);
    try {
      setBundlerFetch(async (url) => {
        throw new Error(`connect ECONNREFUSED ${url}`);
      });
      const b = pimlicoBundler(URL_WITH_KEY);
      const err = (await b.estimate(op).then(
        () => null,
        (e: unknown) => e,
      )) as Error & { code?: string };
      expect(err.code).toBe('UPSTREAM_UNAVAILABLE');
      expect(`${err.message} ${JSON.stringify(err)} ${String(err.stack)}`).not.toContain(KEY);
      setBundlerFetch(
        async () =>
          new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              error: { code: -32500, message: `bad op at ${URL_WITH_KEY}` },
            }),
          ),
      );
      const err2 = (await b.send({ ...op, signature: '0x' }).then(
        () => null,
        (e: unknown) => e,
      )) as Error;
      expect(`${err2.message} ${JSON.stringify(err2)}`).not.toContain(KEY);
    } finally {
      (logger as unknown as { warn: typeof logger.warn }).warn = warn;
    }
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain(KEY);
  });

  test('send not re-signed on retry', async () => {
    const bodies: string[] = [];
    let n = 0;
    setBundlerFetch(async (_url, init) => {
      bodies.push(String(init.body));
      if (n++ === 0) throw new Error('socket hang up');
      return rpcResult(`0x${'ab'.repeat(32)}`);
    });
    const b = altoBundler('http://127.0.0.1:1');
    const hash = await b.send({ ...op, signature: '0x1234' });
    expect(hash).toBe(`0x${'ab'.repeat(32)}`);
    expect(bodies.length).toBe(2);
    expect(bodies[0]).toBe(bodies[1] as string);
    // rpc errors (the bundler answered) are never retried
    bodies.length = 0;
    setBundlerFetch(async (_url, init) => {
      bodies.push(String(init.body));
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'AA25 invalid nonce' } }),
      );
    });
    await expect(b.send({ ...op, signature: '0x1234' })).rejects.toThrow();
    expect(bodies.length).toBe(1);
  });

  test('reads retry at most twice, then UPSTREAM_UNAVAILABLE', async () => {
    let calls = 0;
    setBundlerFetch(async () => {
      calls++;
      throw new Error('ECONNRESET');
    });
    await expect(altoBundler('http://127.0.0.1:1').receipt(`0x${'00'.repeat(32)}`)).rejects.toMatchObject({
      code: 'UPSTREAM_UNAVAILABLE',
    });
    expect(calls).toBe(3);
  });

  test('every request carries a 10 s timeout signal', async () => {
    let signal: AbortSignal | undefined;
    setBundlerFetch(async (_u, init) => {
      signal = init.signal ?? undefined;
      return rpcResult(null);
    });
    expect(await altoBundler('http://127.0.0.1:1').receipt(`0x${'00'.repeat(32)}`)).toBeNull();
    expect(signal).toBeDefined();
  });

  test('alto never sponsors; pimlico maps paymaster fields', async () => {
    await expect(altoBundler('http://x').sponsor(op)).rejects.toBeInstanceOf(NotSponsoredError);
    setBundlerFetch(async () =>
      rpcResult({
        paymaster: '0x00000000000000000000000000000000000000cc',
        paymasterData: '0x01',
        paymasterVerificationGasLimit: '0x10',
        paymasterPostOpGasLimit: '0x20',
        callGasLimit: '0x30',
      }),
    );
    const s = await pimlicoBundler(URL_WITH_KEY).sponsor(op);
    expect(s).toMatchObject({
      paymasterVerificationGasLimit: 16n,
      paymasterPostOpGasLimit: 32n,
      callGasLimit: 48n,
    });
    setBundlerFetch(
      async () =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'policy' } })),
    );
    await expect(pimlicoBundler(URL_WITH_KEY).sponsor(op)).rejects.toBeInstanceOf(NotSponsoredError);
  });
});
