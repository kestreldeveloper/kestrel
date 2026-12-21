import { isoBase64URL } from '@simplewebauthn/server/helpers';
import {
  type Address,
  bytesToHex,
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  type Hex,
  keccak256,
  type PublicClient,
  parseAbi,
  toHex,
  zeroAddress,
} from 'viem';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import type { PasskeyCredential } from './webauthn';

// External contracts: ZeroDev Kernel v3.1 (accountId "kernel.advanced.v0.3.1") and its WebAuthn validator 0.0.3 on
// Robinhood Chain, checked with cast on 2026-12-19 (docs/research/chain-facts.md). They are not ours, so these ABI
// fragments are the ones the deployed bytecode answers to (the 5-argument initialize selector 0x3c3b752b is present).
export const kernelFactoryAbi = parseAbi([
  'function createAccount(bytes data, bytes32 salt) payable returns (address)',
  'function getAddress(bytes data, bytes32 salt) view returns (address)',
]);
export const kernelAccountAbi = parseAbi([
  'function initialize(bytes21 _rootValidator, address hook, bytes validatorData, bytes hookData, bytes[] initConfig)',
  'function execute(bytes32 execMode, bytes executionCalldata) payable',
  'function rootValidator() view returns (bytes21)',
]);

/** Injectable for tests (config is frozen). */
export const accountSettings = { enabled: () => config.ACCOUNTS_ENABLED };

export const KERNEL_FACTORY: Address = getAddress(config.KERNEL_FACTORY_ADDRESS);
export const ENTRYPOINT: Address = getAddress(config.ENTRYPOINT_ADDRESS);
/** Kernel v3 validation type byte for a plain validator module. */
const VALIDATOR_TYPE_VALIDATOR = '0x01';

/** The WebAuthn validator (ZeroDev 0.0.3). Accounts stay off until ACCOUNTS_ENABLED is set (fail closed). */
export function validatorAddress(): Address {
  if (!accountSettings.enabled()) {
    throw new AppError('NO_CAPACITY', 'Passkey accounts are not switched on yet.');
  }
  return getAddress(config.WEBAUTHN_VALIDATOR_ADDRESS);
}

/** keccak256 of the raw credential id bytes: binds the account to this one passkey. */
export function authenticatorIdHash(credentialId: string): Hex {
  return keccak256(bytesToHex(isoBase64URL.toBuffer(credentialId)));
}

/** Validator enable data: abi.encode((uint256 x, uint256 y), bytes32 authenticatorIdHash). */
export function validatorInitData(cred: PasskeyCredential): Hex {
  return encodeAbiParameters(
    [
      {
        type: 'tuple',
        components: [
          { name: 'x', type: 'uint256' },
          { name: 'y', type: 'uint256' },
        ],
      },
      { type: 'bytes32' },
    ],
    [{ x: BigInt(cred.pubX), y: BigInt(cred.pubY) }, authenticatorIdHash(cred.credentialId)],
  );
}

/** Kernel.initialize(rootValidator = 0x01||validator, no hook, validator init, no hook data, no init config). */
export function accountInitData(cred: PasskeyCredential, validator: Address = validatorAddress()): Hex {
  return encodeFunctionData({
    abi: kernelAccountAbi,
    functionName: 'initialize',
    args: [concatHex([VALIDATOR_TYPE_VALIDATOR, validator]), zeroAddress, validatorInitData(cred), '0x', []],
  });
}

const salt32 = (salt: bigint): Hex => {
  if (salt < 0n || salt >= 2n ** 256n) throw new AppError('VALIDATION', 'Bad account salt.');
  return toHex(salt, { size: 32 });
};

/**
 * The account address, read from the factory with eth_call (never computed locally only). Salt 0 is the first
 * account of a passkey. The factory is called directly (the meta factory approves it on 4663, but nothing here
 * needs the meta factory's staking).
 */
export async function predictAddress(
  client: Pick<PublicClient, 'readContract'>,
  cred: PasskeyCredential,
  salt: bigint,
  validator: Address = validatorAddress(),
): Promise<Address> {
  return client.readContract({
    address: KERNEL_FACTORY,
    abi: kernelFactoryAbi,
    functionName: 'getAddress',
    args: [accountInitData(cred, validator), salt32(salt)],
  });
}

export function initCode(
  cred: PasskeyCredential,
  salt: bigint,
  validator: Address = validatorAddress(),
): { factory: Address; factoryData: Hex } {
  return {
    factory: KERNEL_FACTORY,
    factoryData: encodeFunctionData({
      abi: kernelFactoryAbi,
      functionName: 'createAccount',
      args: [accountInitData(cred, validator), salt32(salt)],
    }),
  };
}
