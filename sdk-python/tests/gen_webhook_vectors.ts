// Writes tests/webhook_vectors.json: signatures made by sdk/src/webhooks.ts (the same HMAC the server signs with) and
// the verdict verifyWebhook gives, so the Python port and the server are tested against the same cases. Regenerate:
//   cd backend/sdk-python && bun tests/gen_webhook_vectors.ts > tests/webhook_vectors.json
import { signWebhook, verifyWebhook } from '../../sdk/src/webhooks';

const SECRET = 'whsec_dGVzdC1vbmx5LXNpZ25pbmctc2VjcmV0LWZvci12ZWN0b3Jz';
const OTHER = 'whsec_YW5vdGhlci10ZXN0LW9ubHktc2VjcmV0LWZvci12ZWN0b3Jz';
const T = 1_797_811_200;
const BODY =
  '{"id":"evt_0123456789abcdef0123456789abcdef","type":"card.delivered","created":1797811200,"data":{"orderId":"ord_00000000000000000000000000000001","status":"delivered","cardId":"7","last4":"4242"}}';

type Case = {
  name: string;
  secret: string;
  header: string | null;
  body: string;
  now: number;
  tolerance: number;
};
const good = await signWebhook(SECRET, T, BODY);
const sig = good.split('v1=')[1] as string;
const cases: Case[] = [
  { name: 'valid', secret: SECRET, header: good, body: BODY, now: T, tolerance: 300 },
  {
    name: 'valid at the edge of the tolerance',
    secret: SECRET,
    header: good,
    body: BODY,
    now: T + 300,
    tolerance: 300,
  },
  { name: 'too old', secret: SECRET, header: good, body: BODY, now: T + 301, tolerance: 300 },
  { name: 'from the future', secret: SECRET, header: good, body: BODY, now: T - 301, tolerance: 300 },
  { name: 'wider tolerance', secret: SECRET, header: good, body: BODY, now: T + 3600, tolerance: 3600 },
  { name: 'wrong secret', secret: OTHER, header: good, body: BODY, now: T, tolerance: 300 },
  {
    name: 'body changed',
    secret: SECRET,
    header: good,
    body: BODY.replace('4242', '4243'),
    now: T,
    tolerance: 300,
  },
  {
    name: 'body with a trailing newline',
    secret: SECRET,
    header: good,
    body: `${BODY}\n`,
    now: T,
    tolerance: 300,
  },
  {
    name: 'timestamp changed',
    secret: SECRET,
    header: `t=${T + 1},v1=${sig}`,
    body: BODY,
    now: T,
    tolerance: 300,
  },
  {
    name: 'second v1 matches',
    secret: SECRET,
    header: `t=${T},v1=${'0'.repeat(64)},v1=${sig}`,
    body: BODY,
    now: T,
    tolerance: 300,
  },
  {
    name: 'only a wrong v1',
    secret: SECRET,
    header: `t=${T},v1=${'0'.repeat(64)}`,
    body: BODY,
    now: T,
    tolerance: 300,
  },
  {
    name: 'upper case hex is refused',
    secret: SECRET,
    header: `t=${T},v1=${sig.toUpperCase()}`,
    body: BODY,
    now: T,
    tolerance: 300,
  },
  {
    name: 'spaces after commas',
    secret: SECRET,
    header: `t=${T}, v1=${sig}`,
    body: BODY,
    now: T,
    tolerance: 300,
  },
  {
    name: 'unknown scheme only',
    secret: SECRET,
    header: `t=${T},v0=${sig}`,
    body: BODY,
    now: T,
    tolerance: 300,
  },
  {
    name: 'unknown scheme beside v1',
    secret: SECRET,
    header: `t=${T},v0=abc,v1=${sig}`,
    body: BODY,
    now: T,
    tolerance: 300,
  },
  { name: 'no timestamp', secret: SECRET, header: `v1=${sig}`, body: BODY, now: T, tolerance: 300 },
  {
    name: 'two timestamps',
    secret: SECRET,
    header: `t=${T},t=${T},v1=${sig}`,
    body: BODY,
    now: T,
    tolerance: 300,
  },
  {
    name: 'timestamp not a number',
    secret: SECRET,
    header: `t=abc,v1=${sig}`,
    body: BODY,
    now: T,
    tolerance: 300,
  },
  {
    name: 'truncated signature',
    secret: SECRET,
    header: `t=${T},v1=${sig.slice(0, 63)}`,
    body: BODY,
    now: T,
    tolerance: 300,
  },
  { name: 'empty header', secret: SECRET, header: '', body: BODY, now: T, tolerance: 300 },
  { name: 'missing header', secret: SECRET, header: null, body: BODY, now: T, tolerance: 300 },
  { name: 'garbage header', secret: SECRET, header: 'garbage', body: BODY, now: T, tolerance: 300 },
  { name: 'empty secret', secret: '', header: good, body: BODY, now: T, tolerance: 300 },
  {
    name: 'non-ascii body',
    secret: SECRET,
    header: await signWebhook(SECRET, T, '{"memo":"café ☕"}'),
    body: '{"memo":"café ☕"}',
    now: T,
    tolerance: 300,
  },
];

const out = [];
for (const c of cases) {
  out.push({ ...c, expect: await verifyWebhook(c.secret, c.header, c.body, c.tolerance, c.now) });
}
process.stdout.write(
  `${JSON.stringify({ secret: SECRET, t: T, body: BODY, header: good, cases: out }, null, 2)}\n`,
);
