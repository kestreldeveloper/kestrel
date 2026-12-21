import { and, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { memberCredentials } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { writeAudit } from './audit';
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
export async function removeCredential(input: {
  orgId: string;
  memberId: string;
  credentialId: string;
}): Promise<{ kind: 'passkey' | 'wallet'; id: string; sessionsEnded: number }> {
  return getDb().transaction(async (tx) => {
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
export async function revokeAllMySessions(p: Principal): Promise<number> {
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
  const ended = await revokeSessionsOf(principals);
  await writeAudit(
    ms.length > 0
      ? ms.map((m) => ({
          orgId: m.orgId,
          actorMemberId: m.memberId,
          actor: p,
          action: 'sessions.revoke_all' as const,
          targetMemberId: m.memberId,
          detail: { sessionsEnded: ended },
        }))
      : [{ orgId: null, actor: p, action: 'sessions.revoke_all', detail: { sessionsEnded: ended } }],
  );
  return ended;
}
