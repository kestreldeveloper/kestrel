import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, isNull, lt, or } from 'drizzle-orm';
import { type Address, getAddress, type Hex, isAddress, verifyMessage } from 'viem';
import { parseSiweMessage } from 'viem/siwe';
import { config } from '../../config';
import { type DbOrTx, getDb } from '../../db/client';
import { authSessions, memberCredentials, orgMembers } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import {
  type AuthenticationResponseJSON,
  assertionOptions,
  challengeOf,
  consumeChallenge,
  type PasskeyCredential,
  type RegistrationResponseJSON,
  registrationOptions,
  storeChallenge,
  verifyAssertion,
  verifyRegistration,
} from '../accounts/webauthn';

// Member sign-in for organizations: a passkey (WebAuthn assertion over a single-use server challenge) or a wallet
// (a sign-in-with-Ethereum message carrying a single-use nonce). Either gives a session: a random token whose sha256
// is stored, sent back as an HttpOnly cookie and in the body (for API clients, as `Authorization: Bearer kss_...`).

export type Principal = { kind: 'passkey' | 'wallet'; id: string };

/** Runtime settings (config is frozen; tests override these). */
export const authSettings = {
  origins: (): string[] => [...config.AUTH_ORIGINS],
  rpId: (): string => config.WEBAUTHN_RP_ID,
  chainId: (): number => config.CHAIN_ID,
  sessionHours: (): number => config.SESSION_HOURS,
  cookieSecure: (): boolean => config.NODE_ENV === 'production',
};

export const SESSION_COOKIE = 'kestrel_session';
export const CHALLENGE_TTL_S = 300;
export const SIWE_STATEMENT = 'Sign in to Kestrel.';
/** Sign-in endpoints: 10 a minute per IP /64. */
export const AUTH_LIMIT = { points: 10, windowSec: 60 } as const;

export const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex');

function passkeyConfig(): { rpId: string; origins: string[] } {
  const rpId = authSettings.rpId();
  const origins = authSettings.origins();
  if (!rpId || origins.length === 0) throw new AppError('NO_CAPACITY', 'Passkey sign-in is not set up yet.');
  return { rpId, origins };
}

// ---------- passkeys ----------

/** Options for navigator.credentials.create (a new passkey). The challenge is single use, 300 s. */
export async function passkeyRegistrationOptions(label: string) {
  const { rpId } = passkeyConfig();
  return registrationOptions({ userHandle: label.slice(0, 64) || 'Kestrel member', rpId, rpName: 'Kestrel' });
}

/** Checks a new passkey against a challenge we issued (consumed first, so a response is accepted once). */
export async function verifyNewPasskey(resp: RegistrationResponseJSON): Promise<PasskeyCredential> {
  const { rpId, origins } = passkeyConfig();
  const challenge = challengeOf(resp);
  if (!(await consumeChallenge('reg', challenge)))
    throw new AppError('VALIDATION', 'This passkey request expired or was already used. Start again.');
  return verifyRegistration(resp, { challenge, origin: origins, rpId });
}

/** Options for navigator.credentials.get. With a credential id the browser offers only that passkey. */
export async function passkeyLoginOptions(credentialIds: string[] = []) {
  const { rpId } = passkeyConfig();
  const options = await assertionOptions(credentialIds, rpId);
  await storeChallenge('auth', options.challenge, CHALLENGE_TTL_S);
  return options;
}

type CredRow = typeof memberCredentials.$inferSelect;

export function credentialOf(row: CredRow): PasskeyCredential {
  if (row.kind !== 'passkey' || !row.credentialId || !row.pubX || !row.pubY || !row.rpId)
    throw new AppError('FORBIDDEN', 'This member has no passkey.');
  return {
    credentialId: row.credentialId,
    pubX: row.pubX as Hex,
    pubY: row.pubY as Hex,
    rpId: row.rpId,
    counter: row.counter,
  };
}

/**
 * Verifies an assertion against a stored passkey (every org row of that credential carries the same key) for an
 * expected challenge, then moves the signature counter forward on all of them. A counter that did not move (when
 * either side counts) is refused: a cloned authenticator.
 */
export async function verifyPasskeyAssertion(
  assertion: AuthenticationResponseJSON,
  challenge: string,
  db: DbOrTx = getDb(),
): Promise<CredRow> {
  const { rpId, origins } = passkeyConfig();
  const rows = await db
    .select()
    .from(memberCredentials)
    .where(and(eq(memberCredentials.kind, 'passkey'), eq(memberCredentials.credentialId, assertion.id)));
  const [first] = rows;
  if (!first) throw new AppError('UNAUTHENTICATED', 'This passkey is not registered with Kestrel.');
  const stored = Math.max(...rows.map((r) => r.counter));
  let counter: number;
  try {
    ({ counter } = await verifyAssertion(
      assertion,
      { ...credentialOf(first), counter: stored },
      {
        challenge,
        origin: origins,
        rpId,
      },
    ));
  } catch (err) {
    if (err instanceof AppError)
      throw new AppError('UNAUTHENTICATED', 'The passkey signature did not verify.');
    throw err;
  }
  if ((counter !== 0 || stored !== 0) && counter <= stored) {
    logger.warn({ credential: assertion.id.slice(0, 8) }, 'passkey counter did not increase');
    throw new AppError('UNAUTHENTICATED', 'The passkey signature did not verify.');
  }
  if (counter !== 0) {
    const moved = await db
      .update(memberCredentials)
      .set({ counter })
      .where(
        and(
          eq(memberCredentials.credentialId, assertion.id),
          or(lt(memberCredentials.counter, counter), eq(memberCredentials.counter, 0)),
        ),
      )
      .returning({ id: memberCredentials.id });
    if (moved.length === 0) throw new AppError('UNAUTHENTICATED', 'The passkey signature did not verify.');
  }
  return first;
}

/** Passkey sign-in: the assertion must answer a login challenge we issued (single use). */
export async function loginWithPasskey(assertion: AuthenticationResponseJSON): Promise<Principal> {
  const challenge = challengeOf(assertion);
  if (!(await consumeChallenge('auth', challenge)))
    throw new AppError('UNAUTHENTICATED', 'This sign-in request expired or was already used. Start again.');
  const row = await verifyPasskeyAssertion(assertion, challenge);
  return { kind: 'passkey', id: row.credentialId as string };
}

// ---------- wallets (sign-in with Ethereum) ----------

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const nonceKey = (n: string) => `auth:siwe:${n}`;

export async function createSiweNonce(): Promise<string> {
  let out = '';
  while (out.length < 24)
    for (const b of randomBytes(48)) if (b < 248 && out.length < 24) out += ALNUM[b % 62];
  await getRedis().set(nonceKey(out), '1', 'EX', CHALLENGE_TTL_S);
  return out;
}

/** Injectable for tests. Plain wallets (EOAs) only: a contract wallet's signature does not verify here. */
export const siweDeps = {
  now: () => new Date(),
  verify: (address: Address, message: string, signature: Hex) =>
    verifyMessage({ address, message, signature }),
};

function refuse(check: string): never {
  logger.warn({ check }, 'wallet sign-in refused');
  throw new AppError('UNAUTHENTICATED', 'We could not verify your wallet signature. Please try again.');
}

/** Checks a sign-in message: our domain and origin, our chain, our statement, fresh, a nonce we issued, signed. */
export async function verifySiwe(message: string, signature: Hex): Promise<Address> {
  const origins = authSettings.origins();
  if (origins.length === 0) throw new AppError('NO_CAPACITY', 'Wallet sign-in is not set up yet.');
  let p: ReturnType<typeof parseSiweMessage>;
  try {
    p = parseSiweMessage(message);
  } catch {
    return refuse('parse');
  }
  if (!p.domain || !p.address || !p.uri || !p.nonce || !p.issuedAt || !p.chainId || !isAddress(p.address))
    refuse('fields');
  const hosts = origins.map((o) => new URL(o).host);
  if (!hosts.includes(p.domain)) refuse('domain');
  try {
    if (!origins.includes(new URL(p.uri).origin)) refuse('uri');
  } catch {
    refuse('uri');
  }
  if (p.chainId !== authSettings.chainId()) refuse('chain');
  if (p.version !== '1') refuse('version');
  if (p.statement !== SIWE_STATEMENT) refuse('statement');
  const now = siweDeps.now().getTime();
  const issued = p.issuedAt.getTime();
  if (issued > now + 60_000 || issued < now - 600_000) refuse('issued_at');
  if (p.expirationTime && p.expirationTime.getTime() <= now) refuse('expiration');
  if (p.notBefore && p.notBefore.getTime() > now) refuse('not_before');
  if (!/^[A-Za-z0-9]{16,}$/.test(p.nonce) || (await getRedis().del(nonceKey(p.nonce))) !== 1) refuse('nonce');
  let ok = false;
  try {
    ok = await siweDeps.verify(p.address, message, signature);
  } catch {
    ok = false;
  }
  if (!ok) refuse('signature');
  return getAddress(p.address);
}

export async function loginWithWallet(message: string, signature: Hex): Promise<Principal> {
  const address = await verifySiwe(message, signature);
  return { kind: 'wallet', id: address.toLowerCase() };
}

// ---------- sessions ----------

export const SESSION_TOKEN = /^kss_[A-Za-z0-9_-]{43}$/;

export async function createSession(
  principal: Principal,
  meta: { ipHash?: string | null } = {},
  now = new Date(),
): Promise<{ token: string; expiresAt: Date }> {
  const token = `kss_${randomBytes(32).toString('base64url')}`;
  const expiresAt = new Date(now.getTime() + authSettings.sessionHours() * 3600_000);
  await getDb()
    .insert(authSessions)
    .values({
      tokenHash: sha256Hex(token),
      kind: principal.kind,
      principal: principal.id,
      ipHash: meta.ipHash ?? null,
      createdAt: now,
      expiresAt,
    });
  return { token, expiresAt };
}

export async function loadSession(token: string | null, now = new Date()): Promise<Principal | null> {
  if (!token || !SESSION_TOKEN.test(token)) return null;
  const [row] = await getDb()
    .select()
    .from(authSessions)
    .where(and(eq(authSessions.tokenHash, sha256Hex(token)), gt(authSessions.expiresAt, now)));
  return row ? { kind: row.kind, id: row.principal } : null;
}

export async function revokeSession(token: string | null): Promise<void> {
  if (!token || !SESSION_TOKEN.test(token)) return;
  await getDb()
    .delete(authSessions)
    .where(eq(authSessions.tokenHash, sha256Hex(token)));
}

export function sessionCookie(token: string, maxAgeSec: number): string {
  return [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSec}`,
    ...(authSettings.cookieSecure() ? ['Secure'] : []),
  ].join('; ');
}

export function clearedCookie(): string {
  return sessionCookie('', 0);
}

/** The session token from `Authorization: Bearer kss_...` or the session cookie. */
export function sessionTokenOf(headers: { authorization?: string; cookie?: string }): string | null {
  const bearer = headers.authorization?.match(/^Bearer\s+(kss_\S+)$/)?.[1];
  if (bearer) return bearer;
  for (const part of (headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === SESSION_COOKIE) return v.join('=') || null;
  }
  return null;
}

// ---------- memberships ----------

export type Membership = { orgId: string; memberId: string; role: (typeof orgMembers.$inferSelect)['role'] };

/** The active memberships of a principal (invites not yet accepted and removed members excluded). */
export async function membershipsOf(p: Principal, db: DbOrTx = getDb()): Promise<Membership[]> {
  const match =
    p.kind === 'passkey'
      ? and(eq(memberCredentials.kind, 'passkey'), eq(memberCredentials.credentialId, p.id))
      : and(eq(memberCredentials.kind, 'wallet'), eq(memberCredentials.walletAddress, p.id.toLowerCase()));
  const rows = await db
    .select({ orgId: orgMembers.orgId, memberId: orgMembers.id, role: orgMembers.role })
    .from(memberCredentials)
    .innerJoin(orgMembers, eq(orgMembers.id, memberCredentials.memberId))
    .where(and(match, isNull(orgMembers.removedAt), isNull(orgMembers.inviteHash)));
  return rows;
}

/** Drops expired sessions (housekeeping; safe to call any time). */
export async function pruneSessions(now = new Date()): Promise<number> {
  const gone = await getDb()
    .delete(authSessions)
    .where(lt(authSessions.expiresAt, now))
    .returning({ id: authSessions.id });
  return gone.length;
}
