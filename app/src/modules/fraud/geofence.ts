import { readFileSync, statSync } from 'node:fs';
import type { Context } from 'hono';
import { getConnInfo } from 'hono/bun';
import { type CountryResponse, Reader } from 'mmdb-lib';
import { config } from '../../config';
import { clientIpFrom } from '../../lib/ratelimit';
import { CLOUDFLARE_RANGES } from './cloudflare';

/** OFAC comprehensively sanctioned regions . Regions inside Ukraine are not country codes: not covered. */
export const SANCTIONED_COUNTRIES = ['CU', 'IR', 'KP', 'SY'] as const;

export const geoSettings = {
  trustProxy: config.TRUST_PROXY,
  /** unknown country refuses a card (default: on in production). */
  cardFailClosed: config.CARD_GEO_FAIL_CLOSED ?? config.NODE_ENV === 'production',
  cardBlocked: new Set<string>([...config.CARD_BLOCKED_COUNTRIES, ...SANCTIONED_COUNTRIES]),
};

// ---------- CIDR matching (IPv4 and IPv6, BigInt) ----------

type Net = { v6: boolean; base: bigint; bits: number };

function parseIp(ip: string): { v6: boolean; n: bigint } | null {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const s = mapped ? (mapped[1] as string) : ip;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) {
    let n = 0n;
    for (const part of s.split('.')) {
      const o = Number(part);
      if (o > 255) return null;
      n = (n << 8n) | BigInt(o);
    }
    return { v6: false, n };
  }
  if (!/^[0-9a-fA-F:]+$/.test(s) || !s.includes(':')) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? (halves[0] as string).split(':') : [];
  const tail = halves.length === 2 && halves[1] ? (halves[1] as string).split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...tail];
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    n = (n << 16n) | BigInt(`0x${g}`);
  }
  return { v6: true, n };
}

function parseNet(cidr: string): Net {
  const [ip, bits] = cidr.split('/') as [string, string];
  const p = parseIp(ip);
  if (!p) throw new Error(`bad CIDR ${cidr}`);
  return { v6: p.v6, base: p.n, bits: Number(bits) };
}

const NETS: Net[] = CLOUDFLARE_RANGES.map(parseNet);

export function isCloudflarePeer(ip: string | undefined | null): boolean {
  if (!ip) return false;
  const p = parseIp(ip);
  if (!p) return false;
  const width = p.v6 ? 128 : 32;
  return NETS.some((n) => {
    if (n.v6 !== p.v6) return false;
    const shift = BigInt(width - n.bits);
    return p.n >> shift === n.base >> shift;
  });
}

// ---------- country ----------

export function peerOf(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}

// ---------- local country database (DB-IP IP to Country Lite, CC BY 4.0, fetched by provision.sh) ----------

/** What the geofence needs from a country database (mmdb-lib's Reader; tests swap in their own). */
export type CountryDb = {
  get(ip: string): { country?: { iso_code?: string } } | null;
  metadata: { buildEpoch: Date };
};

export const geoipSettings = {
  path: config.GEOIP_DB_PATH,
  /** Older than this (by the database's own build date) counts as stale: the geofence is off. */
  maxAgeDays: config.GEOIP_MAX_AGE_DAYS,
  /** The worker warns this many days before the database goes stale (a new month needs provision.sh --geoip). */
  warnDays: config.GEOIP_WARN_DAYS,
  /** How often the file is looked at again (a newer copy is picked up without a restart). */
  recheckMs: 10 * 60_000,
  cacheSize: 10_000,
  open: (path: string): CountryDb => new Reader<CountryResponse>(readFileSync(path)),
  mtime: (path: string): number => statSync(path).mtimeMs,
};

type GeoState =
  | { on: true; builtAt: string }
  | { on: false; reason: 'missing' | 'unreadable' | 'stale'; builtAt?: string };
let loaded: { db: CountryDb | null; mtime: number; checkedAt: number; state: GeoState } | null = null;
const lookups = new Map<string, string | null>();

export const resetGeoip = (): void => {
  loaded = null;
  lookups.clear();
};

function current(now = Date.now()): { db: CountryDb | null; state: GeoState } {
  if (loaded && now - loaded.checkedAt < geoipSettings.recheckMs) return loaded;
  let mtime: number;
  try {
    mtime = geoipSettings.mtime(geoipSettings.path);
  } catch {
    loaded = { db: null, mtime: 0, checkedAt: now, state: { on: false, reason: 'missing' } };
    lookups.clear();
    return loaded;
  }
  let db = loaded && loaded.mtime === mtime ? loaded.db : null;
  if (!db) {
    lookups.clear();
    try {
      db = geoipSettings.open(geoipSettings.path);
    } catch {
      loaded = { db: null, mtime, checkedAt: now, state: { on: false, reason: 'unreadable' } };
      return loaded;
    }
  }
  const built = db.metadata.buildEpoch;
  const builtAt = built.toISOString();
  const state: GeoState =
    now - built.getTime() > geoipSettings.maxAgeDays * 86_400_000
      ? { on: false, reason: 'stale', builtAt }
      : { on: true, builtAt };
  // a stale database answers nothing (the geofence is off), and is read again at the next recheck
  loaded = { db: state.on ? db : null, mtime, checkedAt: now, state };
  return loaded;
}

/** whether the card country check can see countries (the health answer reports it). */
export function geofenceState(now = Date.now()): GeoState {
  return current(now).state;
}

/** Whole days until the database goes stale (0 or less: stale now); null when there is no readable database. */
export function geofenceDaysLeft(now = Date.now()): number | null {
  const { builtAt } = current(now).state;
  if (!builtAt) return null;
  return Math.floor((Date.parse(builtAt) + geoipSettings.maxAgeDays * 86_400_000 - now) / 86_400_000);
}

/** The country of a public address from the local database, cached; null when unknown or the database is off. */
export function lookupCountry(ip: string, now = Date.now()): string | null {
  const { db } = current(now);
  if (!db) return null;
  const hit = lookups.get(ip);
  if (hit !== undefined) return hit;
  let v: string | null = null;
  try {
    const code = db.get(ip)?.country?.iso_code?.toUpperCase();
    v = code && /^[A-Z]{2}$/.test(code) ? code : null;
  } catch {
    v = null; // not an IP address
  }
  if (lookups.size >= geoipSettings.cacheSize) lookups.clear();
  lookups.set(ip, v);
  return v;
}

/**
 * The request's country. `cf-ipcountry` only from a Cloudflare peer and with TRUST_PROXY; XX (unknown) and T1
 * (Tor) are unknown. any other peer (Caddy on loopback, DNS only) is resolved from the real client address
 * (clientIp's rules: X-Forwarded-For only from a loopback proxy) in the local country database.
 */
export function countryOf(
  c: Pick<Context, 'req'>,
  peer: string | undefined = peerOf(c as Context),
): string | null {
  if (geoSettings.trustProxy && isCloudflarePeer(peer)) {
    const v = c.req.header('cf-ipcountry')?.trim().toUpperCase();
    if (!v || !/^[A-Z]{2}$/.test(v) || v === 'XX' || v === 'T1') return null;
    return v;
  }
  return lookupCountry(clientIpFrom(c, peer));
}

/** a blocked country is refused; unknown is refused when CARD_GEO_FAIL_CLOSED (production), else allowed. */
export function cardCountryAllowed(country: string | null): boolean {
  if (country === null) return !geoSettings.cardFailClosed;
  return !geoSettings.cardBlocked.has(country);
}
