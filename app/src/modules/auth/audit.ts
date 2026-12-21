import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { type DbOrTx, getDb } from '../../db/client';
import { type AuthAuditAction, apiKeys, authAudit, orgMembers, webhookEndpoints } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { logger } from '../../lib/logger';
import type { Principal } from './service';

// Security audit rows (r2-ops-01): credential adds and removals, owner actions (API keys, members, roles, policy) and
// "sign out everywhere", webhook changes (r3-auth-01). The row is written in the same transaction as the action
// (r3-auth-08): pass the action's `tx` to writeAudit, so an action without its row never commits. A credential add also raises a notice: an alert to the operator channel (one per credential)
// and the row itself, which the member and the org's owners read at GET /v1/orgs/:id/audit. Members have no email
// address in Kestrel, so the alert channel and the audit list are the notice.

/** Who acted: the session's credential, or (webhooks with `webhooks:write`) an API key. */
export type AuditActor = Principal | { kind: 'api_key'; id: string };

export type AuditInput = {
  orgId: string | null;
  actorMemberId?: string | null;
  actor: AuditActor;
  action: AuthAuditAction;
  targetMemberId?: string | null;
  proof?: { kind: 'passkey' | 'wallet'; id: string } | null;
  detail?: Record<string, unknown>;
};

export const principalTag = (p: AuditActor): string =>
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
        kind === 'added'
          ? 'A sign-in credential was added for a member. If the member did not do this, remove it and sign out ' +
              'everywhere, then revoke the API keys and webhooks it confirmed (GET /v1/orgs/:id/audit, rows ' +
              'api_key.create and webhook.create with this proof; the remove answer lists them).'
          : 'A sign-in credential was removed from a member. The API keys and webhooks it confirmed stay until an ' +
              'owner revokes them (the remove answer and the audit row list them).',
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

export type MadeWith = {
  apiKeys: { orgId: string; keyId: string; name: string }[];
  webhooks: { orgId: string; webhookId: string; url: string }[];
  /** ACC-02: invites (still open) whose creation these credentials confirmed. */
  invites: { orgId: string; memberId: string; role: string; label: string }[];
};

/**
 * r3-auth-09: the API keys and webhooks, still active, whose creation was confirmed (step-up proof) by one of these
 * credentials, in these orgs. They belong to the org, not to the credential, so removing the credential or signing
 * out everywhere leaves them: the answer and the audit row list them so an owner can revoke them. ACC-02: the same
 * for invites still open (not accepted, not removed, not expired), so an owner invite minted with a stolen
 * credential shows up in the recovery answer.
 */
export async function madeWith(
  orgIds: string[],
  credentials: Principal[],
  db: DbOrTx = getDb(),
): Promise<MadeWith> {
  const out: MadeWith = { apiKeys: [], webhooks: [], invites: [] };
  if (orgIds.length === 0 || credentials.length === 0) return out;
  const tags = new Set(credentials.map((p) => principalTag(p)));
  const rows = await db
    .select({
      orgId: authAudit.orgId,
      action: authAudit.action,
      kind: authAudit.proofKind,
      id: authAudit.proofId,
      detail: authAudit.detail,
      target: authAudit.targetMemberId,
    })
    .from(authAudit)
    .where(
      and(
        inArray(authAudit.orgId, orgIds),
        inArray(authAudit.action, ['api_key.create', 'webhook.create', 'member.add']),
        inArray(
          authAudit.proofId,
          credentials.map((p) => (p.kind === 'wallet' ? p.id.toLowerCase() : p.id)),
        ),
      ),
    );
  const keyIds: string[] = [];
  const hookIds: string[] = [];
  const inviteIds: string[] = [];
  for (const r of rows) {
    if (!r.kind || !r.id || !tags.has(principalTag({ kind: r.kind, id: r.id }))) continue;
    const d = (r.detail ?? {}) as { keyId?: unknown; webhookId?: unknown };
    if (r.action === 'api_key.create' && typeof d.keyId === 'string') keyIds.push(d.keyId);
    if (r.action === 'webhook.create' && typeof d.webhookId === 'string') hookIds.push(d.webhookId);
    if (r.action === 'member.add' && r.target) inviteIds.push(r.target);
  }
  if (keyIds.length)
    out.apiKeys = await db
      .select({ orgId: apiKeys.orgId, keyId: apiKeys.id, name: apiKeys.name })
      .from(apiKeys)
      .where(and(inArray(apiKeys.id, keyIds), inArray(apiKeys.orgId, orgIds), isNull(apiKeys.revokedAt)));
  if (hookIds.length)
    out.webhooks = await db
      .select({ orgId: webhookEndpoints.orgId, webhookId: webhookEndpoints.id, url: webhookEndpoints.url })
      .from(webhookEndpoints)
      .where(
        and(
          inArray(webhookEndpoints.id, hookIds),
          inArray(webhookEndpoints.orgId, orgIds),
          eq(webhookEndpoints.active, true),
        ),
      );
  if (inviteIds.length)
    out.invites = await db
      .select({
        orgId: orgMembers.orgId,
        memberId: orgMembers.id,
        role: orgMembers.role,
        label: orgMembers.label,
      })
      .from(orgMembers)
      .where(
        and(
          inArray(orgMembers.id, inviteIds),
          inArray(orgMembers.orgId, orgIds),
          isNotNull(orgMembers.inviteHash),
          isNull(orgMembers.removedAt),
          gt(orgMembers.inviteExpiresAt, new Date()),
        ),
      );
  return out;
}
