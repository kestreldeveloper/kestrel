import { randomUUID } from 'node:crypto';
import { type Address, getAddress, type Hex, type PublicClient } from 'viem';
import { entryPoint07Abi } from 'viem/account-abstraction';
import { config, secrets } from '../../config';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { publicClient } from '../../lib/viem';
import { type Bundler, NotSponsoredError, pimlicoBundler } from './bundler';
import { accountSettings, ENTRYPOINT, initCode, predictAddress } from './kernel';
import { type Reservation, releaseSponsor, reserveSponsor } from './sponsor';
import {
  type Call,
  encodeExecute,
  hashChallenge,
  opFromJson,
  opToJson,
  type UnsignedUserOp,
  userOpHash,
  webauthnSignature,
} from './userop';
import { type AuthenticationResponseJSON, challengeOf, type PasskeyCredential } from './webauthn';

// An org's passkey smart account (Kernel v3.1, one P-256 passkey as root validator) and the ERC-4337 operations it
// signs: prepare (estimate, maybe sponsor, hash) -> the passkey signs the op hash -> submit to the bundler. Kestrel
// never signs for an org. Everything here refuses while ACCOUNTS_ENABLED is false or no bundler URL is set.

export type AccountClient = Pick<PublicClient, 'readContract' | 'getCode' | 'estimateFeesPerGas'>;
type Deps = {
  client: AccountClient;
  bundler: () => Bundler;
  chainId: number;
  ethUsdPrice8: () => Promise<bigint>;
};

const defaults: Deps = {
  client: publicClient,
  bundler: () => {
    if (!secrets.BUNDLER_URL) throw new AppError('NO_CAPACITY', 'Passkey accounts are not switched on yet.');
    return pimlicoBundler(secrets.BUNDLER_URL);
  },
  chainId: config.CHAIN_ID,
  ethUsdPrice8: async () => (await import('../checkout/price')).ethUsdPrice8(),
};
let deps: Deps = defaults;
/** Test hook. */
export function setAccountsDeps(next: Partial<Deps> | undefined): void {
  deps = next ? { ...defaults, ...next } : defaults;
}

export const PREP_TTL_S = 120;
const PAYMASTER_GAS_ALLOWANCE = 200_000n;
const prepKey = (id: string) => `accounts:prep:${id}`;

function assertEnabled(): void {
  if (!accountSettings.enabled())
    throw new AppError('NO_CAPACITY', 'Passkey accounts are not switched on yet.');
}

/** The account address of a passkey (salt 0 is its first account), read from the factory. */
export async function accountAddressOf(cred: PasskeyCredential, salt = 0n): Promise<Address> {
  assertEnabled();
  return predictAddress(deps.client, cred, salt);
}

export async function isDeployed(address: Address): Promise<boolean> {
  const code = await deps.client.getCode({ address });
  return !!code && code !== '0x';
}

type Prepared = { orgId: string; op: Record<string, string>; hash: Hex; reservation: Reservation | null };

const maxCostWei = (op: UnsignedUserOp, paymasterGas: bigint): bigint =>
  (op.callGasLimit + op.verificationGasLimit + op.preVerificationGas + paymasterGas) * op.maxFeePerGas;

/**
 * Builds the operation for `calls` from the org's account and returns the hash the passkey signs (as a WebAuthn
 * challenge). Sponsorship is tried only inside the daily cap; otherwise the account pays its own gas.
 */
export async function prepareUserOp(input: {
  orgId: string;
  cred: PasskeyCredential;
  salt?: bigint;
  calls: Call[];
  now?: Date;
}): Promise<{ id: string; userOp: UnsignedUserOp; hash: Hex; challenge: string; sponsored: boolean }> {
  assertEnabled();
  const bundler = deps.bundler();
  const salt = input.salt ?? 0n;
  const sender = getAddress(await predictAddress(deps.client, input.cred, salt));
  const deployed = await isDeployed(sender);
  const [nonce, fees] = await Promise.all([
    deps.client.readContract({
      address: ENTRYPOINT,
      abi: entryPoint07Abi,
      functionName: 'getNonce',
      args: [sender, 0n],
    }),
    deps.client.estimateFeesPerGas(),
  ]);
  let op: UnsignedUserOp = {
    sender,
    nonce,
    ...(deployed ? {} : initCode(input.cred, salt)),
    callData: encodeExecute(input.calls),
    callGasLimit: 0n,
    verificationGasLimit: 0n,
    preVerificationGas: 0n,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
  };
  op = { ...op, ...(await bundler.estimate(op)) };

  let reservation: Reservation | null = null;
  let price: bigint | null = null;
  try {
    price = await deps.ethUsdPrice8();
  } catch {
    price = null;
  }
  const reserved = await reserveSponsor({
    orgId: input.orgId,
    maxCostWei: maxCostWei(op, PAYMASTER_GAS_ALLOWANCE),
    ethUsdPrice8: price,
    now: input.now,
  });
  if (reserved.ok) {
    try {
      op = { ...op, ...(await bundler.sponsor(op)) };
      reservation = reserved.reservation;
    } catch (err) {
      if (!(err instanceof NotSponsoredError)) logger.warn({ err: (err as Error).message }, 'sponsor failed');
      await releaseSponsor(reserved.reservation);
    }
  }
  const hash = userOpHash(op, deps.chainId);
  const id = randomUUID();
  const prepared: Prepared = { orgId: input.orgId, op: opToJson(op), hash, reservation: null };
  if (reservation) prepared.reservation = reservation;
  await getRedis().set(
    prepKey(id),
    JSON.stringify(prepared, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
    'EX',
    PREP_TTL_S,
  );
  return { id, userOp: op, hash, challenge: hashChallenge(hash), sponsored: reservation !== null };
}

/** Sends a prepared operation with the passkey assertion over its hash. Single use. */
export async function submitUserOp(input: {
  orgId: string;
  prepId: string;
  assertion: AuthenticationResponseJSON;
}): Promise<Hex> {
  assertEnabled();
  if (!/^[0-9a-f-]{36}$/.test(input.prepId))
    throw new AppError('NOT_FOUND', 'This operation expired. Prepare it again.');
  const raw = await getRedis().getdel(prepKey(input.prepId));
  if (!raw) throw new AppError('NOT_FOUND', 'This operation expired. Prepare it again.');
  const prepared = JSON.parse(raw) as Prepared & {
    reservation: (Omit<Reservation, 'costMicros'> & { costMicros: string }) | null;
  };
  if (prepared.orgId !== input.orgId)
    throw new AppError('FORBIDDEN', 'This operation belongs to another organization.');
  const op = opFromJson(prepared.op);
  if (userOpHash(op, deps.chainId) !== prepared.hash)
    throw new AppError('CONFLICT', 'The operation changed. Prepare it again.');
  if (challengeOf(input.assertion) !== hashChallenge(prepared.hash))
    throw new AppError('VALIDATION', 'The passkey signed a different operation.');
  const signature = webauthnSignature(input.assertion);
  try {
    return await deps.bundler().send({ ...op, signature });
  } catch (err) {
    if (prepared.reservation)
      await releaseSponsor({ ...prepared.reservation, costMicros: BigInt(prepared.reservation.costMicros) });
    throw err;
  }
}
