// r1b-ops-02 regression (review PoC sanctions-refresh, and the skeptic's skep-02 turned round). The worker refreshes
// the OFAC list daily, a truncated or older list is refused (and alerts), a newer committed snapshot replaces an older
// list already in Redis, the age is known from the first boot, and with fail-closed on a stale list refuses quotes.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { alertSettings } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { closeRedis, getRedis } from '../../lib/redis';
import {
  ensureSanctionsLoaded,
  isSanctioned,
  refreshSanctions,
  sanctionsAgeHours,
  sanctionsDeps,
  sanctionsPass,
  sanctionsSettings,
  snapshotDeps,
} from './sanctions';

const stream = (s: string) => new Response(s).body as ReadableStream<Uint8Array>;
const sdn = (date: string, addresses: string[]) =>
  `<sdnList><publshInformation><Publish_Date>${date}</Publish_Date></publshInformation>${addresses
    .map((a) => `<id><idType>Digital Currency Address - ETH</idType><idNumber>${a}</idNumber></id>`)
    .join('')}</sdnList>`;
const addr = (i: number) => `0x${i.toString(16).padStart(40, '0')}`;
const LISTED = '0x0330070fd38ec3bb94f58fa55d40368271e9e54a';

const saved = {
  download: sanctionsDeps.download,
  snapshot: snapshotDeps.snapshot,
  settings: { ...sanctionsSettings },
  alert: { ...alertSettings },
};
let alerts: string[] = [];
beforeEach(async () => {
  const keys = [...(await getRedis().keys('fraud:*')), ...(await getRedis().keys('alert:fraud:*'))];
  if (keys.length) await getRedis().del(...keys);
  alerts = [];
  alertSettings.url = 'https://hooks.test/x';
  alertSettings.fetch = async (_u, init) => {
    alerts.push(String(init.body));
    return new Response('ok');
  };
});
afterEach(() => {
  sanctionsDeps.download = saved.download;
  snapshotDeps.snapshot = saved.snapshot;
  Object.assign(sanctionsSettings, saved.settings);
  Object.assign(alertSettings, saved.alert);
});
afterAll(closeRedis);

test('the worker entry point starts the daily refresh, and a tick downloads when the list is a day old', async () => {
  const worker = readFileSync(join(import.meta.dir, '../../bin/worker.ts'), 'utf8');
  expect(worker).toMatch(/startSanctionsRefresh\(\)/); // fdae6f8: only ensureSanctionsLoaded, no refresh at all
  await ensureSanctionsLoaded();
  const age = await sanctionsAgeHours();
  console.log(
    `[r1b-ops-02] committed snapshot ${snapshotDeps.snapshot().date}: sanctionsAgeHours()=${age?.toFixed(1)}`,
  );
  expect(age).not.toBeNull(); // fdae6f8: null until a download, so a list of any age raised nothing
  let downloads = 0;
  sanctionsDeps.download = async () => {
    downloads++;
    return stream(sdn('12/20/2026', [...snapshotDeps.snapshot().addresses, addr(7)]));
  };
  expect(await sanctionsPass()).toBe('refreshed');
  expect(await isSanctioned(addr(7))).toBe(true);
  expect(await sanctionsPass()).toBe('fresh'); // just downloaded: the next tick does not download again
  expect(downloads).toBe(1);
  sanctionsSettings.now = () => Date.now() + 24 * 3_600_000;
  expect(await sanctionsPass()).toBe('refreshed');
  expect(downloads).toBe(2);
});

test('a truncated list is refused, keeps the loaded one, and alerts', async () => {
  await ensureSanctionsLoaded();
  const before = await getRedis().scard('fraud:sdn');
  sanctionsDeps.download = async () =>
    stream(sdn('12/20/2026', [addr(1), addr(2), addr(3), addr(4), addr(5)]));
  await expect(refreshSanctions()).rejects.toThrow('refused');
  expect(await getRedis().scard('fraud:sdn')).toBe(before);
  expect(await isSanctioned(LISTED)).toBe(true);
  expect(alerts).toHaveLength(1);
  expect(JSON.parse(alerts[0] as string).text).toContain('REFUSED');
  // within the threshold (10% by default) it loads
  const keep = snapshotDeps.snapshot().addresses.slice(0, Math.ceil(before * 0.9));
  sanctionsDeps.download = async () => stream(sdn('12/20/2026', keep));
  expect((await refreshSanctions()).count).toBe(keep.length);
});

test('a list published before the loaded one is refused', async () => {
  sanctionsDeps.download = async () => stream(sdn('12/20/2026', [addr(1)]));
  await refreshSanctions();
  sanctionsDeps.download = async () => stream(sdn('12/19/2026', [addr(1), addr(2)]));
  await expect(refreshSanctions()).rejects.toThrow('older');
});

test('skep-02 turned round: a redeploy with a newer committed snapshot reaches a populated Redis', async () => {
  await ensureSanctionsLoaded(); // first boot: the 2026-12-07 snapshot
  const old = snapshotDeps.snapshot();
  const added = '0x00000000000000000000000000000000deadbeef';
  snapshotDeps.snapshot = () => ({ ...old, date: '2026-12-20', addresses: [...old.addresses, added] });
  await ensureSanctionsLoaded(); // a redeploy with the new snapshot
  expect(await isSanctioned(added)).toBe(true); // fdae6f8: false, the populated set was kept
  // an older snapshot never replaces a newer list
  snapshotDeps.snapshot = () => old;
  await ensureSanctionsLoaded();
  expect(await isSanctioned(added)).toBe(true);
});

test('fail closed: a list older than SANCTIONS_MAX_AGE_DAYS refuses quotes until a refresh lands', async () => {
  sanctionsSettings.failClosed = () => true;
  sanctionsSettings.maxAgeDays = () => 7;
  await ensureSanctionsLoaded();
  // the loaded list is dated far back (an old snapshot, no download since)
  await getRedis().hset('fraud:sdn:meta', { date: '2026-01-01', source: 'snapshot' });
  snapshotDeps.snapshot = () => ({ ...saved.snapshot(), date: '2026-01-01' });
  const err = await isSanctioned(LISTED).catch((e) => e);
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).code).toBe('NO_CAPACITY');
  sanctionsDeps.download = async () => stream(sdn('12/20/2026', saved.snapshot().addresses));
  await refreshSanctions();
  expect(await isSanctioned(LISTED)).toBe(true);
  // off (the default outside production): a stale list still screens
  sanctionsSettings.failClosed = () => false;
  await getRedis().hset('fraud:sdn:meta', { source: 'snapshot', date: '2026-01-01' });
  expect(await isSanctioned(LISTED)).toBe(true);
});
