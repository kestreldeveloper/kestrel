import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { type DbOrTx, getDb } from '../../db/client';
import { memberCredentials, orgMembers } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { type MadeWith, madeWith, writeAudit } from './audit';
import { membershipsOf, type Principal, revokeSessionsOf } from './service';

// A member's sign-in credentials (r2-ops-01): list them, remove one (never the last), and sign out everywhere.

export type CredentialView = { kind: 'passkey' | 'wallet'; id: string; addedAt: string };

export async function listCredentials(orgId: string, memberId: string): Promise<CredentialView[]> {
  const rows = await getDb()
    .select()
    .from(memberCredentials)
    .where(and(eq(memberCredentials.orgId, orgId), eq(memberCredentials.memberId, memberId)))
    .orderBy(memberCredentials.createdAt, memberCredentials.id);
  return rows.map((r) => ({
    kind: r.kind,
    id: (r.kind === 'wallet' ? r.walletAddress : r.credentialId) ?? '',
    addedAt: r.createdAt.toISOString(),
  }));
}

/**
 * Removes one credential (a passkey id, or a wallet address) from one member. Refused when it is the member's last
 * one: they could never sign in again (remove the member instead). Serialised per member, so two removals at once
 * cannot both pass the check. A credential left on no member at all also loses its sessions.
 */
export async function removeCredential(
  input: {
    orgId: string;
    memberId: string;
    credentialId: string;
  },
  db: DbOrTx = getDb(),
): Promise<{ kind: 'passkey' | 'wallet'; id: string; sessionsEnded: number }> {
  return db.transaction(async (tx) => {
    const locked = await tx.execute(
      sql`select id from org_members where id = ${input.memberId} and org_id = ${input.orgId} and removed_at is null for update`,
    );
    if (locked.length === 0) throw new AppError('NOT_FOUND', 'Member not found.');
    const rows = await tx
      .select()
      .from(memberCredentials)
      .where(and(eq(memberCredentials.orgId, input.orgId), eq(memberCredentials.memberId, input.memberId)));
    const wanted = input.credentialId.startsWith('0x')
      ? input.credentialId.toLowerCase()
      : input.credentialId;
    const target = rows.find((r) =>
      r.kind === 'wallet' ? r.walletAddress === wanted : r.credentialId === input.credentialId,
    );
    if (!target) throw new AppError('NOT_FOUND', 'This member has no such passkey or wallet.');
    if (rows.length <= 1)
      throw new AppError(
        'CONFLICT',
        'This is the last passkey or wallet of the member: add another first, or remove the member.',
      );
    await tx.delete(memberCredentials).where(eq(memberCredentials.id, target.id));
    const kind = target.kind;
    const id = (kind === 'wallet' ? target.walletAddress : target.credentialId) ?? '';
    const left = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(memberCredentials)
      .where(
        kind === 'wallet'
          ? and(eq(memberCredentials.kind, 'wallet'), eq(memberCredentials.walletAddress, id))
          : and(eq(memberCredentials.kind, 'passkey'), eq(memberCredentials.credentialId, id)),
      );
    const sessionsEnded = (left[0]?.n ?? 0) === 0 ? await revokeSessionsOf([{ kind, id }], tx) : 0;
    return { kind, id, sessionsEnded };
  });
}

/**
 * Sign out everywhere: ends every session of every credential held by this person's members (the principal itself,
 * and their other passkeys and wallets), including sessions opened with a passkey someone else planted.
 */
export async function revokeAllMySessions(p: Principal): Promise<{ ended: number; madeWith: MadeWith }> {
  const ms = await membershipsOf(p);
  const principals: Principal[] = [p];
  if (ms.length > 0) {
    const rows = await getDb()
      .select({
        kind: memberCredentials.kind,
        cid: memberCredentials.credentialId,
        w: memberCredentials.walletAddress,
      })
      .from(memberCredentials)
      .where(
        inArray(
          memberCredentials.memberId,
          ms.map((m) => m.memberId),
        ),
      );
    for (const r of rows) {
      const id = r.kind === 'wallet' ? r.w : r.cid;
      if (id) principals.push({ kind: r.kind, id });
    }
  }
  // r3-auth-08: the sessions end and the rows are written together; r3-auth-09: the keys and webhooks these
  // credentials confirmed are not revoked (they belong to the org), but they are listed in the answer and the rows
  return getDb().transaction(async (tx) => {
    const ended = await revokeSessionsOf(principals, tx);
    const made = await madeWith(
      ms.map((m) => m.orgId),
      principals,
      tx,
    );
    await writeAudit(
      ms.length > 0
        ? ms.map((m) => ({
            orgId: m.orgId,
            actorMemberId: m.memberId,
            actor: p,
            action: 'sessions.revoke_all' as const,
            targetMemberId: m.memberId,
            detail: {
              sessionsEnded: ended,
              apiKeysLeft: made.apiKeys.filter((k) => k.orgId === m.orgId).map((k) => k.keyId),
              webhooksLeft: made.webhooks.filter((w) => w.orgId === m.orgId).map((w) => w.webhookId),
              invitesLeft: made.invites.filter((i) => i.orgId === m.orgId).map((i) => i.memberId),
            },
          }))
        : [{ orgId: null, actor: p, action: 'sessions.revoke_all', detail: { sessionsEnded: ended } }],
      tx,
    );
    return { ended, madeWith: made };
  });
}

/**
 * r3-auth-04: a removed member's credentials leave with it. The rows are deleted (the audit row of the removal keeps
 * which ones they were), so the same wallet or passkey can be added to the org again, and the sessions of a
 * credential now held by no member anywhere end: a person removed from their only org is signed out. A credential
 * that is still a member elsewhere keeps its sessions; it has lost this org at once (memberships are read per
 * request). Run inside the removal's transaction.
 */
export async function dropMemberCredentials(
  orgId: string,
  memberId: string,
  tx: DbOrTx,
): Promise<{ credentials: { kind: 'passkey' | 'wallet'; id: string }[]; sessionsEnded: number }> {
  const gone = await tx
    .delete(memberCredentials)
    .where(and(eq(memberCredentials.orgId, orgId), eq(memberCredentials.memberId, memberId)))
    .returning();
  const credentials = gone
    .map((r) => ({ kind: r.kind, id: (r.kind === 'wallet' ? r.walletAddress : r.credentialId) ?? '' }))
    .filter((c) => c.id !== '');
  const orphaned: Principal[] = [];
  for (const c of credentials) {
    const [left] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(memberCredentials)
      .innerJoin(orgMembers, eq(orgMembers.id, memberCredentials.memberId))
      .where(
        and(
          isNull(orgMembers.removedAt),
          c.kind === 'wallet'
            ? and(eq(memberCredentials.kind, 'wallet'), eq(memberCredentials.walletAddress, c.id))
            : and(eq(memberCredentials.kind, 'passkey'), eq(memberCredentials.credentialId, c.id)),
        ),
      );
    if ((left?.n ?? 0) === 0) orphaned.push(c);
  }
  const sessionsEnded = orphaned.length > 0 ? await revokeSessionsOf(orphaned, tx) : 0;
  return { credentials, sessionsEnded };
}
