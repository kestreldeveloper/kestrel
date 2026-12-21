import type { Address, Hex } from 'viem';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { ENTRYPOINT } from './kernel';
import { stubSignature, toRpcUserOp, type UnsignedUserOp } from './userop';

export interface Bundler {
  estimate(
    op: UnsignedUserOp,
  ): Promise<Pick<UnsignedUserOp, 'callGasLimit' | 'verificationGasLimit' | 'preVerificationGas'>>;
  sponsor(op: UnsignedUserOp): Promise<
    Pick<
      UnsignedUserOp,
      'paymaster' | 'paymasterData' | 'paymasterVerificationGasLimit' | 'paymasterPostOpGasLimit'
    > &
      // a paymaster that re-estimates with its own validation returns the limits to use with it
      Partial<Pick<UnsignedUserOp, 'callGasLimit' | 'verificationGasLimit' | 'preVerificationGas'>>
  >;
  send(op: UnsignedUserOp & { signature: Hex }): Promise<Hex /* userOpHash */>;
  receipt(hash: Hex): Promise<{ success: boolean; txHash: Hex; actualGasCost: bigint } | null>;
}

export const BUNDLER_TIMEOUT_MS = 10_000;
export const BUNDLER_READ_RETRIES = 2;

/** Thrown by a bundler that cannot sponsor (local Alto) or when the paymaster declines. */
export class NotSponsoredError extends Error {
  constructor() {
    super('NOT_SPONSORED');
    this.name = 'NotSponsoredError';
  }
}

/** Removes the API key from anything that might hold the bundler URL. */
export function redactUrl(text: string): string {
  return text
    .replace(/(apikey=)[^&\s"']+/gi, '$1[redacted]')
    .replace(/(\/rpc\/)[^/?\s"']{16,}/g, '$1[redacted]');
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
let fetchImpl: FetchLike = (input, init) => fetch(input, init);
/** Test hook: swap the transport. */
export function setBundlerFetch(f: FetchLike | undefined): void {
  fetchImpl = f ?? ((input, init) => fetch(input, init));
}

class RpcError extends Error {
  constructor(
    public readonly rpcCode: number,
    message: string,
  ) {
    super(message);
  }
}

const unavailable = () =>
  new AppError('UPSTREAM_UNAVAILABLE', 'The transaction service is unavailable. Try again.');

/**
 * One JSON-RPC call. Network errors on read methods are retried up to twice; a write (`send`) is retried only with the
 * very same body (same op bytes, so the same userOpHash). Errors never carry the URL or the raw upstream text.
 */
async function rpcCall(
  url: string,
  method: string,
  params: unknown[],
  opts: { retries: number },
): Promise<unknown> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(BUNDLER_TIMEOUT_MS),
      });
    } catch (err) {
      logger.warn(
        { method, attempt, url: redactUrl(url), err: redactUrl(String((err as Error)?.message ?? err)) },
        'bundler network error',
      );
      if (attempt < opts.retries) continue;
      throw unavailable();
    }
    let json: { result?: unknown; error?: { code?: number; message?: string } };
    try {
      json = (await res.json()) as typeof json;
    } catch {
      logger.warn({ method, status: res.status, url: redactUrl(url) }, 'bundler bad response');
      throw unavailable();
    }
    if (json.error) {
      const message = redactUrl(String(json.error.message ?? 'error'));
      logger.warn({ method, code: json.error.code, message, url: redactUrl(url) }, 'bundler rpc error');
      throw new RpcError(Number(json.error.code ?? 0), message);
    }
    return json.result;
  }
}

const hexToBig = (v: unknown): bigint => (typeof v === 'string' || typeof v === 'number' ? BigInt(v) : 0n);

function jsonRpcBundler(
  url: string,
  sponsorFn: (op: UnsignedUserOp) => ReturnType<Bundler['sponsor']>,
): Bundler {
  const read = (method: string, params: unknown[]) =>
    rpcCall(url, method, params, { retries: BUNDLER_READ_RETRIES });
  return {
    async estimate(op) {
      try {
        const r = (await read('eth_estimateUserOperationGas', [
          toRpcUserOp({ ...op, signature: stubSignature() }),
          ENTRYPOINT,
        ])) as Record<string, string>;
        return {
          callGasLimit: hexToBig(r.callGasLimit),
          verificationGasLimit: hexToBig(r.verificationGasLimit),
          preVerificationGas: hexToBig(r.preVerificationGas),
        };
      } catch (err) {
        if (err instanceof RpcError) {
          throw new AppError('CHAIN_STATE', 'This action would fail on chain, so it was not sent.', 409);
        }
        throw err;
      }
    },
    sponsor: sponsorFn,
    async send(op) {
      try {
        return (await rpcCall(url, 'eth_sendUserOperation', [toRpcUserOp(op), ENTRYPOINT], {
          retries: BUNDLER_READ_RETRIES,
        })) as Hex;
      } catch (err) {
        if (err instanceof RpcError) {
          // "already known": the same bytes reached the bundler on an earlier attempt
          if (/already known|already in mempool/i.test(err.message)) return '0x' as Hex;
          throw new AppError('CHAIN_STATE', 'The transaction service refused this operation.', 409);
        }
        throw err;
      }
    },
    async receipt(hash) {
      try {
        const r = (await read('eth_getUserOperationReceipt', [hash])) as {
          success?: boolean;
          actualGasCost?: string;
          receipt?: { transactionHash?: Hex };
        } | null;
        if (!r) return null;
        return {
          success: r.success === true,
          txHash: (r.receipt?.transactionHash ?? '0x') as Hex,
          actualGasCost: hexToBig(r.actualGasCost),
        };
      } catch (err) {
        if (err instanceof RpcError) return null;
        throw err;
      }
    },
  };
}

/** Pimlico: bundler and verifying paymaster on one URL. The URL carries the key and is never logged unredacted. */
export function pimlicoBundler(url: string): Bundler {
  return jsonRpcBundler(url, async (op) => {
    let r: Record<string, string>;
    try {
      r = (await rpcCall(
        url,
        'pm_sponsorUserOperation',
        [toRpcUserOp({ ...op, signature: stubSignature() }), ENTRYPOINT],
        {
          retries: BUNDLER_READ_RETRIES,
        },
      )) as Record<string, string>;
    } catch (err) {
      if (err instanceof RpcError) throw new NotSponsoredError();
      throw err;
    }
    if (!r?.paymaster) throw new NotSponsoredError();
    return {
      paymaster: r.paymaster as Address,
      paymasterData: (r.paymasterData ?? '0x') as Hex,
      paymasterVerificationGasLimit: hexToBig(r.paymasterVerificationGasLimit),
      paymasterPostOpGasLimit: hexToBig(r.paymasterPostOpGasLimit),
      ...(r.callGasLimit ? { callGasLimit: hexToBig(r.callGasLimit) } : {}),
      ...(r.verificationGasLimit ? { verificationGasLimit: hexToBig(r.verificationGasLimit) } : {}),
      ...(r.preVerificationGas ? { preVerificationGas: hexToBig(r.preVerificationGas) } : {}),
    };
  });
}

/** Local Alto for tests: no paymaster, so sponsor always throws NotSponsoredError. */
export function altoBundler(url: string): Bundler {
  return jsonRpcBundler(url, async () => {
    throw new NotSponsoredError();
  });
}
