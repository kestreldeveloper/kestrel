import { and, eq, inArray } from 'drizzle-orm';
import type { Context } from 'hono';
import { parseSiweMessage } from 'viem/siwe';
import { z } from 'zod';
import { getDb } from '../../db/client';
import { memberCredentials } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { getRedis } from '../../lib/redis';
import { assertionOptions, challengeOf } from '../accounts/webauthn';
import { type AuthEnv, assertionSchema, rawJsonBody, Signature } from './http';
import {
  authSettings,
  createSiweNonce,
  membershipsOf,
  type Principal,
  STEP_UP_STATEMENTS,
  type StepUpPurpose,
  sha256Hex,
  verifyPasskeyAssertion,
  verifySiwe,
} from './service';

// Step-up (r2-ops-01): a session alone never adds a credential or performs a privileged owner action. The request
// itself carries `stepUp`, a fresh proof from a credential the member already holds:
//   - a passkey assertion with user verification, over a single-use challenge from POST /v1/auth/step-up/options, or
//   - a wallet message with the purpose's own statement, on a single-use nonce from the same route.
// The challenge (or nonce) is bound, server side, to the purpose, the org, the target (the new passkey's id, the
// member) and the exact request body, and to the session that asked for it. A proof is spent once, on that one action.

export const STEP_UP_TTL_S = 300;

const StepUpProof = z.union([
  z.object({ assertion: assertionSchema }),
  z.object({ message: z.string().max(4096), signature: Signature }),
]);

type Binding = { purpose: StepUpPurpose; orgId: string | null; target: string | null; body: unknown };
type Stored = { purpose: StepUpPurpose; orgId: string | null; bind: string; session: string };

/** JSON with object keys sorted at every level, so the same body always binds the same way. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

export function stepUpBinding(b: Binding): string {
  return sha256Hex(canonical(['kestrel.step-up.v1', b.purpose, b.orgId ?? '', b.target ?? '', b.body ?? {}]));
}

const pkKey = (challenge: string) => `stepup:pk:${challenge}`;
const walletKey = (nonce: string) => `stepup:w:${nonce}`;

/** The members (of this principal) whose credentials may confirm: one org's member, or every membership. */
export async function stepUpMembers(p: Principal, orgId: string | null): Promise<string[]> {
  const ms = await membershipsOf(p);
  const ids = (orgId ? ms.filter((m) => m.orgId === orgId) : ms).map((m) => m.memberId);
  if (ids.length === 0)
    throw new AppError(
      'FORBIDDEN',
      orgId ? 'You are not a member of this organization.' : 'You are not a member of any organization yet.',
    );
  return ids;
}

/**
 * Issues one step-up: WebAuthn assertion options (user verification required) limited to the member's own passkeys,
 * and, when the member has a wallet, a SIWE nonce for the purpose. Both expire after STEP_UP_TTL_S and work once.
 */
export async function stepUpOptions(input: Binding & { principal: Principal; sessionHash: string }) {
  const memberIds = await stepUpMembers(input.principal, input.orgId);
  const creds = await getDb()
    .select({
      kind: memberCredentials.kind,
      credentialId: memberCredentials.credentialId,
      wallet: memberCredentials.walletAddress,
    })
    .from(memberCredentials)
    .where(inArray(memberCredentials.memberId, memberIds));
  const passkeys = [
    ...new Set(creds.filter((c) => c.kind === 'passkey').map((c) => c.credentialId ?? '')),
  ].filter(Boolean);
  const hasWallet = creds.some((c) => c.kind === 'wallet' && c.wallet);
  const stored: Stored = {
    purpose: input.purpose,
    orgId: input.orgId,
    bind: stepUpBinding(input),
    session: input.sessionHash,
  };
  let publicKey: Awaited<ReturnType<typeof assertionOptions>> | null = null;
  if (passkeys.length > 0) {
    const rpId = authSettings.rpId();
    if (!rpId) throw new AppError('NO_CAPACITY', 'Passkey sign-in is not set up yet.');
    publicKey = await assertionOptions(passkeys, rpId);
    await getRedis().set(pkKey(publicKey.challenge), JSON.stringify(stored), 'EX', STEP_UP_TTL_S);
  }
  let wallet: { nonce: string; statement: string; chainId: number } | null = null;
  if (hasWallet) {
    const nonce = await createSiweNonce(input.purpose);
    await getRedis().set(walletKey(nonce), JSON.stringify(stored), 'EX', STEP_UP_TTL_S);
    wallet = { nonce, statement: STEP_UP_STATEMENTS[input.purpose], chainId: authSettings.chainId() };
  }
  return { purpose: input.purpose, publicKey, wallet, expiresInSec: STEP_UP_TTL_S };
}

export type StepUpResult = {
  kind: 'passkey' | 'wallet';
  /** The passkey credential id or the lower case wallet address that confirmed. */
  id: string;
  /** The members (among those allowed) that hold this credential. */
  memberIds: string[];
};

function sameAction(raw: string | null, want: Stored): void {
  if (raw === null)
    throw new AppError(
      'REAUTH_REQUIRED',
      'This confirmation expired or was already used. Ask for a new one.',
    );
  let got: Partial<Stored> = {};
  try {
    got = JSON.parse(raw) as Stored;
  } catch {}
  if (
    got.purpose !== want.purpose ||
    got.orgId !== want.orgId ||
    got.bind !== want.bind ||
    got.session !== want.session
  )
    throw new AppError('FORBIDDEN', 'This confirmation was made for another action. Ask for a new one.');
}

/**
 * Checks a step-up proof for one action. Refuses (403) when there is none, when it was issued for another purpose,
 * org, target, body or session, when it was already used, when it does not verify, or when the credential is not one
 * of `memberIds`'s. On success the proof is spent.
 */
export async function verifyStepUp(
  input: Binding & { proof: unknown; sessionHash: string; memberIds: string[] },
): Promise<StepUpResult> {
  if (input.proof === undefined || input.proof === null)
    throw new AppError(
      'REAUTH_REQUIRED',
      'Confirm this with your passkey or wallet: POST /v1/auth/step-up/options, then send the proof as stepUp.',
    );
  const parsed = StepUpProof.safeParse(input.proof);
  if (!parsed.success)
    throw new AppError('VALIDATION', 'stepUp must be a passkey assertion or a signed message.');
  const want: Stored = {
    purpose: input.purpose,
    orgId: input.orgId,
    bind: stepUpBinding(input),
    session: input.sessionHash,
  };
  const proof = parsed.data;
  if ('assertion' in proof) {
    const challenge = challengeOf(proof.assertion);
    sameAction(
      /^[A-Za-z0-9_-]{16,128}$/.test(challenge) ? await getRedis().getdel(pkKey(challenge)) : null,
      want,
    );
    const rows = await getDb()
      .select({ memberId: memberCredentials.memberId })
      .from(memberCredentials)
      .where(
        and(
          eq(memberCredentials.kind, 'passkey'),
          eq(memberCredentials.credentialId, proof.assertion.id),
          inArray(memberCredentials.memberId, input.memberIds),
        ),
      );
    if (rows.length === 0) throw new AppError('FORBIDDEN', 'This passkey is not one of yours here.');
    try {
      await verifyPasskeyAssertion(proof.assertion, challenge);
    } catch (err) {
      if (err instanceof AppError)
        throw new AppError('FORBIDDEN', 'The passkey confirmation did not verify.');
      throw err;
    }
    return { kind: 'passkey', id: proof.assertion.id, memberIds: [...new Set(rows.map((r) => r.memberId))] };
  }
  let nonce = '';
  try {
    nonce = parseSiweMessage(proof.message).nonce ?? '';
  } catch {}
  sameAction(/^[A-Za-z0-9]{16,64}$/.test(nonce) ? await getRedis().getdel(walletKey(nonce)) : null, want);
  let address: string;
  try {
    address = (
      await verifySiwe(proof.message, proof.signature as `0x${string}`, input.purpose)
    ).toLowerCase();
  } catch (err) {
    if (err instanceof AppError) throw new AppError('FORBIDDEN', 'The wallet confirmation did not verify.');
    throw err;
  }
  const rows = await getDb()
    .select({ memberId: memberCredentials.memberId })
    .from(memberCredentials)
    .where(
      and(
        eq(memberCredentials.kind, 'wallet'),
        eq(memberCredentials.walletAddress, address),
        inArray(memberCredentials.memberId, input.memberIds),
      ),
    );
  if (rows.length === 0) throw new AppError('FORBIDDEN', 'This wallet is not one of yours here.');
  return { kind: 'wallet', id: address, memberIds: [...new Set(rows.map((r) => r.memberId))] };
}

/**
 * The one helper every privileged route uses: reads `stepUp` from the JSON body, binds the rest of the body (without
 * `stepUp`) and the target, and checks the proof against the session of this request.
 */
export async function requireStepUp(
  c: Context<AuthEnv>,
  a: { purpose: StepUpPurpose; orgId: string | null; memberIds: string[]; target?: string | null },
): Promise<StepUpResult> {
  const sessionHash = c.get('sessionHash');
  if (!sessionHash) throw new AppError('UNAUTHENTICATED', 'Sign in first.');
  const raw = (await rawJsonBody(c)) ?? {};
  const { stepUp, ...body } = (typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<
    string,
    unknown
  >;
  return verifyStepUp({
    purpose: a.purpose,
    orgId: a.orgId,
    target: a.target ?? null,
    body,
    proof: stepUp,
    sessionHash,
    memberIds: a.memberIds,
  });
}
