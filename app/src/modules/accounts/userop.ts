import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { isoBase64URL } from '@simplewebauthn/server/helpers';
import {
  type Address,
  bytesToHex,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  type Hex,
  hexToBytes,
  padHex,
} from 'viem';
import { formatUserOperationRequest, getUserOperationHash } from 'viem/account-abstraction';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import { ENTRYPOINT, kernelAccountAbi } from './kernel';
import { isLowS, normaliseS, parseDerSignature } from './webauthn';

export type Call = { to: Address; value: bigint; data: Hex };
export type UnsignedUserOp = {
  sender: Address;
  nonce: bigint;
  factory?: Address;
  factoryData?: Hex;
  callData: Hex;
  callGasLimit: bigint;
  verificationGasLimit: bigint;
  preVerificationGas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  paymaster?: Address;
  paymasterVerificationGasLimit?: bigint;
  paymasterPostOpGasLimit?: bigint;
  paymasterData?: Hex;
};
export type SignedUserOp = UnsignedUserOp & { signature: Hex };

let usePrecompileDefault = config.WEBAUTHN_USE_PRECOMPILE;
/** Test hook: anvil forks have no RIP-7212 precompile, so fork tests use the validator's Solidity verifier path. */
export function setUsePrecompile(v: boolean | undefined): void {
  usePrecompileDefault = v ?? config.WEBAUTHN_USE_PRECOMPILE;
}

/** ERC-7579 execution modes used by Kernel v3: call type 0x00 single, 0x01 batch; default exec type, no selector. */
export const EXEC_MODE_SINGLE: Hex = padHex('0x00', { size: 32, dir: 'right' });
export const EXEC_MODE_BATCH: Hex = padHex('0x01', { size: 32, dir: 'right' });

/** Kernel v3 execute(mode, executionCalldata): packed (to, value, data) for one call, abi-encoded Execution[] for more. */
export function encodeExecute(calls: Call[]): Hex {
  if (calls.length === 0) throw new AppError('VALIDATION', 'Nothing to execute.');
  if (calls.length === 1) {
    const [c] = calls as [Call];
    return encodeFunctionData({
      abi: kernelAccountAbi,
      functionName: 'execute',
      args: [EXEC_MODE_SINGLE, encodePacked(['address', 'uint256', 'bytes'], [c.to, c.value, c.data])],
    });
  }
  const executions = encodeAbiParameters(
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
    [calls.map((c) => ({ target: c.to, value: c.value, callData: c.data }))],
  );
  return encodeFunctionData({
    abi: kernelAccountAbi,
    functionName: 'execute',
    args: [EXEC_MODE_BATCH, executions],
  });
}

/** EntryPoint 0.7 getUserOpHash (checked against the contract by eth_call in userop.fork.test.ts). */
export function userOpHash(op: UnsignedUserOp, chainId: number): Hex {
  return getUserOperationHash({
    chainId,
    entryPointAddress: ENTRYPOINT,
    entryPointVersion: '0.7',
    userOperation: { ...op, signature: '0x' },
  });
}

/** The 32-byte hash as the WebAuthn challenge (base64url): the passkey signs exactly this operation. */
export function hashChallenge(hash: Hex): string {
  return isoBase64URL.fromBuffer(new Uint8Array(hexToBytes(hash)));
}

const SIGNATURE_PARAMS = [
  { name: 'authenticatorData', type: 'bytes' },
  { name: 'clientDataJSON', type: 'string' },
  { name: 'responseTypeLocation', type: 'uint256' },
  { name: 'r', type: 'uint256' },
  { name: 's', type: 'uint256' },
  { name: 'usePrecompiled', type: 'bool' },
] as const;

/** Encodes an assertion for the WebAuthn validator; s is normalised to the low half (the validator refuses high s). */
export function webauthnSignature(
  assertion: AuthenticationResponseJSON,
  usePrecompiled: boolean = usePrecompileDefault,
): Hex {
  const clientDataJSON = isoBase64URL.toUTF8String(assertion.response.clientDataJSON);
  const typeAt = clientDataJSON.lastIndexOf('"type":"webauthn.get"');
  if (typeAt < 0) throw new AppError('VALIDATION', 'Not a passkey assertion.');
  const { r, s } = parseDerSignature(isoBase64URL.toBuffer(assertion.response.signature));
  const sig = encodeAbiParameters(SIGNATURE_PARAMS, [
    bytesToHex(isoBase64URL.toBuffer(assertion.response.authenticatorData)),
    clientDataJSON,
    BigInt(typeAt),
    r,
    normaliseS(s),
    usePrecompiled,
  ]);
  assertLowS(sig);
  return sig;
}

/** Pre-send check: refuses an encoded validator signature whose s is in the high half. */
export function assertLowS(signature: Hex): void {
  let s: bigint;
  try {
    s = decodeAbiParameters(SIGNATURE_PARAMS, signature)[4];
  } catch {
    throw new AppError('VALIDATION', 'Malformed passkey signature.');
  }
  if (!isLowS(s)) throw new AppError('VALIDATION', 'Passkey signature has a high s value.');
}

/** A well-formed signature that fails verification, for gas estimation (ZeroDev's stub). */
export function stubSignature(usePrecompiled: boolean = usePrecompileDefault): Hex {
  return encodeAbiParameters(SIGNATURE_PARAMS, [
    '0x49960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d97631d00000000', // not-a-key: stub authenticatorData
    '{"type":"webauthn.get","challenge":"tbxXNFS9X_4Byr1cMwqKrIGB-_30a0QhZ6y7ucM0BOE","origin":"http://localhost:3000","crossOrigin":false, "other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"}',
    1n,
    44941127272049826721201904734628716258498742255959991581049806490182030242267n,
    9910254599581058084911561569808925251374718953855182016200087235935345969636n,
    usePrecompiled,
  ]);
}

/** JSON-RPC shape (hex quantities) for eth_* bundler methods. */
export function toRpcUserOp(op: UnsignedUserOp & { signature: Hex }): Record<string, unknown> {
  return formatUserOperationRequest(op) as Record<string, unknown>;
}

export function opToJson(op: UnsignedUserOp): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(op))
    if (v !== undefined) out[k] = typeof v === 'bigint' ? `${v}n` : String(v);
  return out;
}

export function opFromJson(json: Record<string, string>): UnsignedUserOp {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(json)) out[k] = /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v;
  return out as UnsignedUserOp;
}
