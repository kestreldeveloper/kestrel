// r1b-ops-03 regression, second layer (the review PoC wind-down-coverage): the Caddy matcher, read from the shipped
// Caddyfile and matched with Caddy's path rules (exact, or * within one segment), covers every order-creating POST
// the app closes. deploy-local.test.sh checks the same matcher from the shell.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const caddy = readFileSync(join(import.meta.dir, '../../scripts/server/Caddyfile'), 'utf8');
const block = caddy.match(/@orders_closed\s*\{([\s\S]*?)\n\t\}/)?.[1] ?? '';
const paths = (block.match(/^\s*path\s+(.+)$/m)?.[1] ?? '').trim().split(/\s+/);
const caddyMatches = (p: string) =>
  paths.some((m) =>
    new RegExp(`^${m.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`).test(p),
  );
const ORDER_CREATING = [
  '/v1/checkout/quote',
  '/v1/topup/quote',
  '/v1/orgs/org_x/checkout/quote',
  '/v1/orgs/org_x/approvals',
  '/v1/orgs/org_x/batches',
  '/v1/orgs/org_x/batches/bat_x/approval',
  '/v1/orgs/org_x/batches/bat_x/pay',
];
const STAYS_OPEN = [
  '/v1/checkout/ord_x/submitted',
  '/v1/orgs/org_x/batches/bat_x/submitted',
  '/v1/webhooks/provider',
];

test('the Caddy wind-down matcher covers every order-creating POST and leaves settlement open', () => {
  expect(paths.length).toBeGreaterThan(0);
  const open = ORDER_CREATING.filter((p) => !caddyMatches(p));
  console.log(
    `[r1b-ops-03] matcher paths: ${paths.join(' ')}\nstill open while ORDERS_CLOSED exists: ${open.join(' ') || 'none'}`,
  );
  expect(open).toEqual([]); // fdae6f8: the /v1/orgs/... routes
  expect(STAYS_OPEN.filter(caddyMatches)).toEqual([]);
});
