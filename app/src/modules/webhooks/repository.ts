import { and, count, desc, eq, sql } from 'drizzle-orm';
import { type DbOrTx, getDb } from '../../db/client';
import { webhookDeliveries, webhookEndpoints } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { newId } from '../orgs/repository';
import { encryptSecret, newSigningSecret, secretHash, webhooksConfigured } from './crypto';
import type { WebhookEvent } from './events';
import { assertDeliverableUrl } from './ssrf';

// Webhook endpoints of an org: create (the secret is shown once), list, disable, rotate the secret. Each change takes
// an optional `audit` callback that runs inside the change's own transaction (r3-auth-08): its row commits with it.

/** Writes the audit row of a webhook change inside that change's transaction. */
export type AuditHook = (tx: DbOrTx, endpoint: EndpointView) => Promise<void>;

export const HOOK_ID = /^whk_[0-9a-f]{32}$/;
export const MAX_ENDPOINTS_PER_ORG = 10;

type EndpointRow = typeof webhookEndpoints.$inferSelect;
export type EndpointView = {
  webhookId: string;
  url: string;
  events: string[];
  active: boolean;
  disabledReason: string | null;
  disabledAt: string | null;
  consecutiveFailures: number;
  createdAt: string;
  secretRotatedAt: string | null;
};

const view = (e: EndpointRow): EndpointView => ({
  webhookId: e.id,
  url: e.url,
  events: e.events,
  active: e.active,
  disabledReason: e.disabledReason,
  disabledAt: e.disabledAt?.toISOString() ?? null,
  consecutiveFailures: e.consecutiveFailures,
  createdAt: e.createdAt.toISOString(),
  secretRotatedAt: e.secretRotatedAt?.toISOString() ?? null,
});

function requireConfigured(): void {
  if (!webhooksConfigured())
    throw new AppError('CONFLICT', 'Webhooks are not set up on this server yet (no signing key).');
}

export async function createEndpoint(
  input: {
    orgId: string;
    url: string;
    events: WebhookEvent[];
  },
  audit?: AuditHook,
): Promise<EndpointView & { secret: string }> {
  requireConfigured();
  const u = await assertDeliverableUrl(input.url);
  const id = newId('whk');
  const secret = newSigningSecret();
  // count and insert under one per-org lock: concurrent creates queue here, so the cap holds (r1b-access-01)
  const row = await getDb().transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`webhook-endpoints:${input.orgId}`}))`);
    const [n] = await tx
      .select({ n: count() })
      .from(webhookEndpoints)
      .where(and(eq(webhookEndpoints.orgId, input.orgId), eq(webhookEndpoints.active, true)));
    if ((n?.n ?? 0) >= MAX_ENDPOINTS_PER_ORG)
      throw new AppError(
        'CONFLICT',
        `An organization can have at most ${MAX_ENDPOINTS_PER_ORG} active webhooks.`,
      );
    const [created] = await tx
      .insert(webhookEndpoints)
      .values({
        id,
        orgId: input.orgId,
        url: u.toString(),
        secretHash: secretHash(secret),
        secretEnc: encryptSecret(secret, id),
        events: [...new Set(input.events)],
      })
      .returning();
    if (audit) await audit(tx, view(created as EndpointRow));
    return created;
  });
  return { ...view(row as EndpointRow), secret };
}

export async function listEndpoints(orgId: string): Promise<EndpointView[]> {
  const rows = await getDb()
    .select()
    .from(webhookEndpoints)
    .where(eq(webhookEndpoints.orgId, orgId))
    .orderBy(desc(webhookEndpoints.createdAt));
  return rows.map(view);
}

export async function findEndpoint(orgId: string, hookId: string): Promise<EndpointRow> {
  if (!HOOK_ID.test(hookId)) throw new AppError('NOT_FOUND', 'Webhook not found.');
  const [row] = await getDb()
    .select()
    .from(webhookEndpoints)
    .where(and(eq(webhookEndpoints.id, hookId), eq(webhookEndpoints.orgId, orgId)));
  if (!row) throw new AppError('NOT_FOUND', 'Webhook not found.');
  return row;
}

/**
 * Stops an endpoint: nothing more is queued for it, and deliveries still waiting are marked failed. Idempotent. A
 * disabled endpoint stays disabled; create a new one to start again.
 */
export async function disableEndpoint(
  orgId: string,
  hookId: string,
  reason: 'owner' | 'failing' = 'owner',
  now = new Date(),
  audit?: AuditHook,
): Promise<EndpointView> {
  const e = await findEndpoint(orgId, hookId);
  if (!e.active) {
    if (audit) await getDb().transaction((tx) => audit(tx, view(e)));
    return view(e);
  }
  return getDb().transaction(async (tx) => {
    const [row] = await tx
      .update(webhookEndpoints)
      .set({ active: false, disabledAt: now, disabledReason: reason })
      .where(and(eq(webhookEndpoints.id, hookId), eq(webhookEndpoints.active, true)))
      .returning();
    await tx
      .update(webhookDeliveries)
      .set({ status: 'failed', lastError: 'endpoint_disabled' })
      .where(and(eq(webhookDeliveries.endpointId, hookId), eq(webhookDeliveries.status, 'pending')));
    const out = view((row ?? e) as EndpointRow);
    if (audit) await audit(tx, out);
    return out;
  });
}

/** A new signing secret, shown once; the old one stops working at once. Deliveries still waiting are signed with it. */
export async function rotateSecret(
  orgId: string,
  hookId: string,
  now = new Date(),
  audit?: AuditHook,
): Promise<EndpointView & { secret: string }> {
  requireConfigured();
  const e = await findEndpoint(orgId, hookId);
  if (!e.active) throw new AppError('CONFLICT', 'This webhook is disabled. Create a new one.');
  const secret = newSigningSecret();
  const row = await getDb().transaction(async (tx) => {
    const [r] = await tx
      .update(webhookEndpoints)
      .set({ secretHash: secretHash(secret), secretEnc: encryptSecret(secret, hookId), secretRotatedAt: now })
      .where(eq(webhookEndpoints.id, hookId))
      .returning();
    if (audit) await audit(tx, view(r as EndpointRow));
    return r;
  });
  return { ...view(row as EndpointRow), secret };
}
