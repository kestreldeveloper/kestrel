import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { enforceLimit } from '../../lib/ratelimit';
import { type Actor, type AuthEnv, jsonBody, readSession } from '../auth/http';
import { membershipsOf } from '../auth/service';
import { authenticateKey } from '../orgs/apikeys';
import { ORG_ID } from '../orgs/repository';
import { WEBHOOK_EVENTS } from './events';
import { createEndpoint, disableEndpoint, listEndpoints, rotateSecret } from './repository';

// /v1/orgs/:id/webhooks (spec section 5): an org owner signed in, or an API key of that org with `webhooks:write`.
// The signing secret is in the answer to create and rotate only.

const CreateBody = z.object({
  url: z.string().trim().min(1).max(2048),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length),
});

const SCOPE = 'webhooks:write';
const ORG_API_LIMIT_PER_MIN = 600;

/**
 * The acting member or key. The org routes' middleware usually set it already (it runs for every /v1/orgs/:id/*
 * path); when it did not, the same rules are applied here.
 */
async function actorOf(c: Context<AuthEnv>): Promise<Actor> {
  const set = c.get('actor');
  if (set) return set;
  const orgId = c.req.param('id') ?? '';
  const key = (c.req.header('authorization') ?? '').match(/^Bearer\s+(kst_\S+)$/)?.[1];
  if (key) {
    const k = await authenticateKey(key);
    if (!k) throw new AppError('UNAUTHENTICATED', 'This API key is not valid.');
    if (k.orgId !== orgId) throw new AppError('FORBIDDEN', 'This API key belongs to another organization.');
    await enforceLimit(c, 'apikey', k.keyId, k.rateLimit, 60);
    await enforceLimit(c, 'apiorg', k.orgId, ORG_API_LIMIT_PER_MIN, 60);
    return { orgId, memberId: k.memberId, role: 'api', via: 'api_key', scopes: k.scopes, keyId: k.keyId };
  }
  const principal = c.get('principal');
  if (!principal) throw new AppError('UNAUTHENTICATED', 'Sign in first.');
  const m = ORG_ID.test(orgId) ? (await membershipsOf(principal)).find((x) => x.orgId === orgId) : undefined;
  if (!m) throw new AppError('FORBIDDEN', 'You are not a member of this organization.');
  return { orgId, memberId: m.memberId, role: m.role, via: 'session', scopes: [] };
}

/** Owners (signed in) or API keys with webhooks:write. */
async function allowWebhooks(c: Context<AuthEnv>): Promise<Actor> {
  const a = await actorOf(c);
  if (a.orgId !== c.req.param('id'))
    throw new AppError('FORBIDDEN', 'You are not a member of this organization.');
  if (a.via === 'api_key') {
    if (!a.scopes.includes(SCOPE))
      throw new AppError('FORBIDDEN', `This API key needs the ${SCOPE} scope for this.`);
    return a;
  }
  if (a.role !== 'owner') throw new AppError('FORBIDDEN', 'Only an owner can manage webhooks.');
  return a;
}

export function webhookRoutes(app: Hono<Env>): void {
  const r = new Hono<AuthEnv>();
  r.use('/v1/orgs/:id/webhooks', readSession);
  r.use('/v1/orgs/:id/webhooks/*', readSession);
  r.use('/v1/orgs/:id/webhooks', async (c, next) => {
    c.header('cache-control', 'no-store');
    await next();
  });
  r.use('/v1/orgs/:id/webhooks/*', async (c, next) => {
    c.header('cache-control', 'no-store');
    await next();
  });

  r.post('/v1/orgs/:id/webhooks', async (c) => {
    const a = await allowWebhooks(c);
    const b = await jsonBody(
      c,
      CreateBody,
      `Send an https url and the events to receive (${WEBHOOK_EVENTS.join(', ')}).`,
    );
    const created = await createEndpoint({ orgId: a.orgId, url: b.url, events: b.events });
    return c.json({ ...created, notice: 'Copy this signing secret now. Kestrel cannot show it again.' }, 201);
  });

  r.get('/v1/orgs/:id/webhooks', async (c) => {
    const a = await allowWebhooks(c);
    return c.json({ webhooks: await listEndpoints(a.orgId) });
  });

  r.post('/v1/orgs/:id/webhooks/:hookId/disable', async (c) => {
    const a = await allowWebhooks(c);
    return c.json(await disableEndpoint(a.orgId, c.req.param('hookId')));
  });

  r.post('/v1/orgs/:id/webhooks/:hookId/rotate', async (c) => {
    const a = await allowWebhooks(c);
    const rotated = await rotateSecret(a.orgId, c.req.param('hookId'));
    return c.json({ ...rotated, notice: 'Copy this signing secret now. The previous one no longer signs.' });
  });

  app.route('/', r);
}
