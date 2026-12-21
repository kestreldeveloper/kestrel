/**
 * Read-only izipay sandbox smoke (D7). Runs the real signed client against the izipay sandbox and prints, per call,
 * the HTTP status and the names of the fields in the answer: never a value, a key, a secret or an address.
 *
 *   calls: GET /balance; GET /cards?page=1&limit=20; GET /balance with a tampered signature (must be refused);
 *          catalog() and quote() (local: izipay has no catalog or quote endpoint, so they send nothing)
 *
 * It refuses anything but a sandbox key (izpk_test_) and forces PROVIDER_LIVE_WRITES off, so invoice, issue, top-up
 * and cancel cannot run. The owner supplies the key in the environment of the one command that runs it:
 *   PROVIDER_API_KEY=... PROVIDER_API_SECRET=... bun scripts/izipay-sandbox.ts
 */
import { createHmac } from 'node:crypto';

process.env.PROVIDER_LIVE_WRITES = 'false';
process.env.PROVIDER_MODE = 'live';
process.env.NODE_ENV = process.env.NODE_ENV ?? 'development';

const key = process.env.PROVIDER_API_KEY ?? '';
const secret = process.env.PROVIDER_API_SECRET ?? '';
if (!key.startsWith('izpk_test_'))
  throw new Error('izipay sandbox smoke: a sandbox key (izpk_test_) is required');
if (!secret) throw new Error('izipay sandbox smoke: PROVIDER_API_SECRET is not set');

const { httpSettings, IZIPAY_BASE_URL } = await import('../src/modules/provider/http');
const { izipayBalance, izipayCards, izipayProvider } = await import('../src/modules/provider/izipay');
const { closeRedis } = await import('../src/lib/redis');

const base = process.env.PROVIDER_BASE_URL || IZIPAY_BASE_URL;
if (!base.startsWith('https://')) throw new Error('izipay sandbox smoke: https only');
let lastStatus = 0;
const realFetch = httpSettings.fetch;
httpSettings.fetch = async (url, init) => {
  const r = await realFetch(url, init);
  lastStatus = r.status;
  return r;
};

/** Field names only, two levels deep. */
const shape = (v: unknown): string => {
  if (Array.isArray(v))
    return `[${v.length} item(s)${v[0] && typeof v[0] === 'object' ? ` of {${Object.keys(v[0]).sort().join(',')}}` : ''}]`;
  if (v && typeof v === 'object')
    return `{${Object.entries(v as Record<string, unknown>)
      .map(([k, x]) =>
        x && typeof x === 'object'
          ? `${k}:${Array.isArray(x) ? `[${x.length}]` : `{${Object.keys(x).sort().join(',')}}`}`
          : k,
      )
      .sort()
      .join(',')}}`;
  return typeof v;
};

const rows: { step: string; status: string; note: string }[] = [];
const step = async (name: string, fn: () => Promise<unknown>) => {
  lastStatus = 0;
  try {
    const out = await fn();
    rows.push({ step: name, status: lastStatus ? String(lastStatus) : 'no call', note: shape(out) });
  } catch (e) {
    const err = e as { outcome?: string; code?: string; message?: string };
    rows.push({
      step: name,
      status: lastStatus ? String(lastStatus) : 'no call',
      note: `error ${err.outcome ?? ''} ${err.code ?? err.message ?? ''}`.trim(),
    });
  }
};

await step('GET /balance', () => izipayBalance());
await step('GET /cards?page=1&limit=20', () => izipayCards());
await step('GET /balance, tampered signature (expect 401)', async () => {
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', secret).update(`${ts}\nGET\n/api/v1/balance\n`).digest('hex');
  const tampered = `${sig.slice(0, -1)}${sig.endsWith('0') ? '1' : '0'}`;
  const r = await realFetch(`${base}/balance`, {
    method: 'GET',
    headers: { authorization: `Bearer ${key}`, 'x-timestamp': ts, 'x-signature': tampered },
    signal: AbortSignal.timeout(15_000),
  });
  lastStatus = r.status;
  await r.body?.cancel();
  return r.status === 401 || r.status === 403 ? 'refused' : 'NOT REFUSED';
});
await step('catalog()', () => izipayProvider.catalog());
await step('quote(mastercard_online, 50 USD)', async () => {
  const q = await izipayProvider.quote('mastercard_online', 50_000_000n);
  return { wholesale: String(q.wholesaleMicros), fee: String(q.feeMicros) };
});

for (const r of rows) console.log(`${r.status.padEnd(8)} ${r.step}  ${r.note}`);
await closeRedis();
process.exit(rows.some((r) => r.note.includes('NOT REFUSED')) ? 1 : 0);
