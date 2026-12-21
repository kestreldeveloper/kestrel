import type { Hono } from 'hono';
import { z } from 'zod';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { clientIp, enforceLimit, hashIp, ipBucket } from '../../lib/ratelimit';
import { rawJsonBody } from '../auth/http';
import { openCard, readCard, sendCode } from './service';

const Link = z.object({ orderId: z.string().max(64), token: z.string().max(64) });
const CodeBody = Link.extend({ email: z.string().min(3).max(254) }).strict();
const OpenBody = Link.extend({ code: z.string().regex(/^\d{6}$/) }).strict();
const ReadBody = z.object({ session: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();

/** The recipient's private card page. POST only and never cached: secrets stay in bodies, out of URLs and logs. */
export function deliveryRoutes(app: Hono<Env>) {
  app.use('/v1/card-link/*', async (c, next) => {
    c.header('cache-control', 'no-store');
    await enforceLimit(c, 'card-link-ip', hashIp(ipBucket(clientIp(c))), 30, 60);
    await next();
  });
  app.post('/v1/card-link/code', async (c) => {
    const b = CodeBody.safeParse(await rawJsonBody(c));
    if (!b.success) throw new AppError('VALIDATION', 'Enter the email address this link was sent to.');
    await sendCode(b.data.orderId, b.data.token, b.data.email);
    return c.json({ sent: true }, 202);
  });
  app.post('/v1/card-link/open', async (c) => {
    const b = OpenBody.safeParse(await rawJsonBody(c));
    if (!b.success) throw new AppError('VALIDATION', 'Enter the 6-digit code.');
    return c.json(await openCard(b.data.orderId, b.data.token, b.data.code));
  });
  app.post('/v1/card-link/details', async (c) => {
    const b = ReadBody.safeParse(await rawJsonBody(c));
    if (!b.success)
      throw new AppError('UNAUTHENTICATED', 'This page has timed out. Ask for a new code.', 401);
    return c.json(await readCard(b.data.session));
  });
}
