import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, isNull, lt, or } from 'drizzle-orm';
import type { Context } from 'hono';
import { config } from '../../config';
import { type DbOrTx, getDb } from '../../db/client';
import { apiKeys, orgMembers } from '../../db/schema';
import { isSandbox } from '../../lib/environment';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { enforceLimit } from '../../lib/ratelimit';
import { newId } from './repository';

// Org API keys (spec section 5). A live key is `kst_` + 40 base64url characters (240 random bits); a key made in the
// developer sandbox is `kst_test_` + 40. Kestrel keeps only the key's sha256 and the part up to 8 characters into the
// secret (12 characters live, 17 in the sandbox); the full key is shown once, when it is created. Each key acts as its
// own org member with the role `api`, so orders it places are attributed and its access ends when the key is revoked.

export const API_SCOPES = [
  'orders:read',
  'orders:write',
  'batches:write',
  'webhooks:write',
  'ledger:read',
] as const;
export type ApiScope = (typeof API_SCOPES)[number];
export const KEY_FORMAT = /^kst_[A-Za-z0-9_-]{40}$/;
export const KEY_ID = /^key_[0-9a-f]{32}$/;
export const PREFIX_LEN = 12;
/** A sandbox key. Never also a live key: a live one is 44 characters, this one 49 (a live secret may begin `test_`). */
export const TEST_KEY_FORMAT = /^kst_test_[A-Za-z0-9_-]{40}$/;
export const TEST_PREFIX_LEN = 17;

/** The format of the environment this process runs as, and the other environment's format it refuses. */
const keyKind = () =>
  isSandbox()
    ? {
        lead: 'kst_test_',
        format: TEST_KEY_FORMAT,
        prefixLen: TEST_PREFIX_LEN,
        other: KEY_FORMAT,
        refusal: 'This is a live API key. The sandbox takes only sandbox keys, which start with kst_test_.',
      }
    : {
        lead: 'kst_',
        format: KEY_FORMAT,
        prefixLen: PREFIX_LEN,
        other: TEST_KEY_FORMAT,
        refusal: 'This is a sandbox API key (kst_test_). It works only on the sandbox API, never here.',
      };

const sha256 = (s: string) => createHash('sha256').update(s).digest();

export type ApiKeyView = {
  keyId: string;
  name: string;
  prefix: string;
  scopes: string[];
  rateLimitPerMin: number;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

const view = (k: typeof apiKeys.$inferSelect): ApiKeyView => ({
  keyId: k.id,
  name: k.name,
  prefix: k.prefix,
  scopes: k.scopes,
  rateLimitPerMin: k.rateLimit,
  createdAt: k.createdAt.toISOString(),
  lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
  revokedAt: k.revokedAt?.toISOString() ?? null,
});

/** Creates a key and its api member. The returned `key` is the only time the full key exists outside the caller. */
export async function createApiKey(
  input: {
    orgId: string;
    name: string;
    scopes: ApiScope[];
    rateLimitPerMin?: number;
    createdBy: string;
  },
  db: DbOrTx = getDb(),
): Promise<ApiKeyView & { key: string }> {
  const kind = keyKind();
  const key = `${kind.lead}${randomBytes(30).toString('base64url')}`;
  const keyId = newId('key');
  const memberId = newId('mem');
  const row = await db.transaction(async (tx) => {
    await tx.insert(orgMembers).values({
      id: memberId,
      orgId: input.orgId,
      role: 'api',
      label: `API key ${input.name}`.slice(0, 80),
      addedBy: input.createdBy,
    });
    const [k] = await tx
      .insert(apiKeys)
      .values({
        id: keyId,
        orgId: input.orgId,
        memberId,
        name: input.name,
        prefix: key.slice(0, kind.prefixLen),
        hash: sha256(key).toString('hex'),
        scopes: [...new Set(input.scopes)],
        rateLimit: input.rateLimitPerMin ?? config.API_KEY_RATE_PER_MIN,
        createdBy: input.createdBy,
      })
      .returning();
    return k as typeof apiKeys.$inferSelect;
  });
  return { ...view(row), key };
}

export async function listApiKeys(orgId: string): Promise<ApiKeyView[]> {
  const rows = await getDb()
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.orgId, orgId))
    .orderBy(desc(apiKeys.createdAt));
  return rows.map(view);
}

/** Revokes a key (and its api member). Idempotent for a key of this org; unknown keys are NOT_FOUND. */
export async function revokeApiKey(
  orgId: string,
  keyId: string,
  now = new Date(),
  db: DbOrTx = getDb(),
): Promise<ApiKeyView> {
  if (!KEY_ID.test(keyId)) throw new AppError('NOT_FOUND', 'API key not found.');
  return db.transaction(async (tx) => {
    const [k] = await tx
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.id, keyId), eq(apiKeys.orgId, orgId)));
    if (!k) throw new AppError('NOT_FOUND', 'API key not found.');
    if (k.revokedAt) return view(k);
    const [r] = await tx.update(apiKeys).set({ revokedAt: now }).where(eq(apiKeys.id, keyId)).returning();
    await tx
      .update(orgMembers)
      .set({ removedAt: now })
      .where(and(eq(orgMembers.id, k.memberId), isNull(orgMembers.removedAt)));
    return view(r as typeof apiKeys.$inferSelect);
  });
}

export type KeyContext = {
  keyId: string;
  orgId: string;
  memberId: string;
  scopes: string[];
  rateLimit: number;
};

/**
 * Finds the live key for a presented secret. Rows are looked up by the non-secret prefix and the hashes compared in
 * constant time. Any failure is the same answer (null), so a caller cannot tell a revoked key from a wrong one. A key
 * of the other environment is refused by its format alone, before any lookup: the answer says which kind it is, never
 * whether it exists.
 */
export async function authenticateKey(presented: string, now = new Date()): Promise<KeyContext | null> {
  const kind = keyKind();
  if (kind.other.test(presented)) throw new AppError('UNAUTHENTICATED', kind.refusal);
  if (!kind.format.test(presented)) return null;
  const want = sha256(presented);
  const rows = await getDb()
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.prefix, presented.slice(0, kind.prefixLen)), isNull(apiKeys.revokedAt)));
  let found: (typeof rows)[number] | null = null;
  for (const r of rows) {
    const have = Buffer.from(r.hash, 'hex');
    if (have.length === want.length && timingSafeEqual(have, want)) found = r;
  }
  if (!found) return null;
  try {
    // at most one write a minute per key
    await getDb()
      .update(apiKeys)
      .set({ lastUsedAt: now })
      .where(
        and(
          eq(apiKeys.id, found.id),
          or(isNull(apiKeys.lastUsedAt), lt(apiKeys.lastUsedAt, new Date(now.getTime() - 60_000))),
        ),
      );
  } catch (err) {
    logger.warn({ keyId: found.id, err: (err as Error).message }, 'api key last_used_at not updated');
  }
  return {
    keyId: found.id,
    orgId: found.orgId,
    memberId: found.memberId,
    scopes: found.scopes,
    rateLimit: found.rateLimit,
  };
}

/**
 * An auth hook for routes outside /v1/orgs (for example the ledger's `authorize`): a valid, unrevoked key with
 * `scope` gives { orgId }; anything else gives null so the route refuses. Rate limits are the same as on org routes.
 */
export function apiKeyAuthorizer(scope: ApiScope) {
  return async (c: Context): Promise<{ orgId: string } | null> => {
    const presented = (c.req.header('authorization') ?? '').match(/^Bearer\s+(kst_\S+)$/)?.[1];
    if (!presented) return null;
    const k = await authenticateKey(presented);
    if (!k?.scopes.includes(scope)) return null;
    await enforceLimit(c, 'apikey', k.keyId, k.rateLimit, 60);
    return { orgId: k.orgId };
  };
}
