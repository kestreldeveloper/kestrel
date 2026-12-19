import { afterEach, expect, test } from 'bun:test';
import { type CountryDb, geoipSettings, geoSettings, resetGeoip } from './geofence';
import { geoipPass } from './geoip-check';

const saved = { ...geoipSettings };
const failClosed = geoSettings.cardFailClosed;
afterEach(() => {
  Object.assign(geoipSettings, saved);
  geoSettings.cardFailClosed = failClosed;
  resetGeoip();
});
const DAY = 86_400_000;
const withDbBuilt = (ageDays: number, now: number) => {
  geoipSettings.mtime = () => 1;
  geoipSettings.open = () =>
    ({ get: () => null, metadata: { buildEpoch: new Date(now - ageDays * DAY) } }) as unknown as CountryDb;
  resetGeoip();
};

test('fresh database: ok; inside the warning window: warning', async () => {
  const now = Date.now();
  withDbBuilt(1, now);
  expect(await geoipPass(now)).toBe('ok');
  withDbBuilt(geoipSettings.maxAgeDays - geoipSettings.warnDays + 1, now);
  expect(await geoipPass(now)).toBe('warning');
});

test('missing or stale database: critical when unknown countries are refused, warning otherwise', async () => {
  const now = Date.now();
  geoipSettings.mtime = () => {
    throw new Error('ENOENT');
  };
  resetGeoip();
  geoSettings.cardFailClosed = true;
  expect(await geoipPass(now)).toBe('critical');
  geoSettings.cardFailClosed = false;
  expect(await geoipPass(now)).toBe('warning');
  withDbBuilt(geoipSettings.maxAgeDays + 1, now);
  geoSettings.cardFailClosed = true;
  expect(await geoipPass(now)).toBe('critical');
});
