import { and, desc, eq, lt, or } from 'drizzle-orm';
import { type DbOrTx, getDb } from '../../db/client';
import { type AuthAuditAction, authAudit } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { logger } from '../../lib/logger';
import type { Principal } from './service';

// Security audit rows (r2-ops-01): credential adds and removals, owner actions (API keys, members, roles, policy) and
// "sign out everywhere". A credential add also raises a notice: an alert to the operator channel (one per credential)
// and the row itself, which the member and the org's owners read at GET /v1/orgs/:id/audit. Members have no email
// address in Kestrel, so the alert channel and the audit list are the notice.

export type AuditInput = {
  orgId: string | null;
  actorMemberId?: string | null;
  actor: Principal;
  action: AuthAuditAction;
  targetMemberId?: string | null;
  proof?: { kind: 'passkey' | 'wallet'; id: string } | null;
  detail?: Record<string, unknown>;
};

export const principalTag = (p: Principal): string =>
  `${p.kind}:${p.kind === 'wallet' ? p.id.toLowerCase() : p.id}`;

export async function writeAudit(rows: AuditInput[], db: DbOrTx = getDb()): Promise<void> {
  if (rows.length === 0) return;
  await db.insert(authAudit).values(
    rows.map((r) => ({
      orgId: r.orgId,
      actorMemberId: r.actorMemberId ?? null,
      actorPrincipal: principalTag(r.actor),
      action: r.action,
      targetMemberId: r.targetMemberId ?? null,
      proofKind: r.proof?.kind ?? null,
      proofId: r.proof?.id ?? null,
      detail: r.detail ?? {},
    })),
  );
}

/** Test seam: the notice for a new credential (the operator alert channel). Never throws. */
export const auditDeps = {
  notify: (key: string, message: string, details: Record<string, unknown>) =>
    sendAlert(key, 'warning', message, details),
};

/**
 * The notice for a credential added to (or removed from) members: one alert per credential and org, naming the org,
 * the member, the credential (first 8 characters only) and the credential that confirmed it. Failures are logged
 * only: the audit row is already written.
 */
export async function noticeCredentialChange(
  kind: 'added' | 'removed',
  rows: { orgId: string; memberId: string }[],
  credential: string,
  proof: { kind: 'passkey' | 'wallet'; id: string } | null,
): Promise<void> {
  for (const r of rows) {
    try {
      await auditDeps.notify(
        `credential-${kind}:${r.orgId}:${r.memberId}:${credential.slice(0, 16)}`,
        `A sign-in credential was ${kind} for a member. If the member did not do this, remove it and sign out everywhere.`,
        {
          orgId: r.orgId,
          memberId: r.memberId,
          credential: credential.slice(0, 8),
          confirmedBy: proof ? `${proof.kind}:${proof.id.slice(0, 8)}` : null,
        },
      );
    } catch (err) {
      logger.error({ err: String(err) }, 'credential notice failed');
    }
  }
}

export type AuditView = {
  id: string;
  action: AuthAuditAction;
  actorMemberId: string | null;
  actor: string;
  targetMemberId: string | null;
  proof: string | null;
  detail: unknown;
  at: string;
};

/**
 * Audit rows of one org, newest first. Owners see every row; other members see the rows they did or that were about
 * them (a credential added to their membership, a role change of theirs).
 */
export async function listAudit(
  orgId: string,
  viewer: { memberId: string; owner: boolean },
  opts: { limit: number; before?: Date | null },
): Promise<AuditView[]> {
  const rows = await getDb()
    .select()
    .from(authAudit)
    .where(
      and(
        eq(authAudit.orgId, orgId),
        viewer.owner
          ? undefined
          : or(eq(authAudit.actorMemberId, viewer.memberId), eq(authAudit.targetMemberId, viewer.memberId)),
        opts.before ? lt(authAudit.ts, opts.before) : undefined,
      ),
    )
    .orderBy(desc(authAudit.ts), desc(authAudit.id))
    .limit(opts.limit);
  return rows.map((r) => ({
    id: r.id.toString(),
    action: r.action,
    actorMemberId: r.actorMemberId,
    actor: r.actorPrincipal,
    targetMemberId: r.targetMemberId,
    proof: r.proofKind && r.proofId ? `${r.proofKind}:${r.proofId}` : null,
    detail: r.detail,
    at: r.ts.toISOString(),
  }));
}
