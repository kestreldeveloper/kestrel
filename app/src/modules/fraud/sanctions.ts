import { createHash } from 'node:crypto';
import exploitFile from '../../../data/sanctions/exploit.json';
import snapshotFile from '../../../data/sanctions/sdn-evm.json';
import { config } from '../../config';
import { sendAlert } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';

// Sanctions screening (spec section 7): the OFAC SDN list's EVM-form digital currency addresses, from the one
// official source, kept as a Redis set. Every paying wallet is screened, on Robinhood Chain and on every Relay origin
// (an EVM address is the same on every chain). The committed snapshot seeds the set so screening never runs empty.
/** R1: the one official source. No mirror is ever read. */
export const SDN_URL = 'https://www.treasury.gov/ofac/downloads/sdn.xml';
export const SDN_MAX_BYTES = 50 * 1024 * 1024;
const OFFICIAL_HOST = /(^|\.)(treas|treasury)\.gov$/;
/** OFAC's list service answers with a redirect to its own published-files bucket (GovCloud); that exact host is allowed. */
const OFFICIAL_BUCKET = 'wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com';
const officialHost = (h: string) => OFFICIAL_HOST.test(h) || h === OFFICIAL_BUCKET;

export type SdnParse = { addresses: string[]; sha256: string; date: string; bytes: number };

const ID_BLOCK =
  /<idType>Digital Currency Address - [A-Z0-9]+<\/idType>\s*<idNumber>\s*(0x[0-9a-fA-F]{40})\s*<\/idNumber>/;
const PUBLISH_DATE = /<Publish_Date>\s*(\d{2})\/(\d{2})\/(\d{4})\s*<\/Publish_Date>/;

/**
 * R1: streams the SDN XML chunk by chunk (never the whole file as one string), refuses more than `maxBytes`, and
 * visits every byte once: the carry-over buffer only ever holds one unfinished <id> block. Every EVM-form
 * "Digital Currency Address - *" id (ETH, ETC, ARB, BSC, USDC, USDT with a 0x address) becomes a lowercase address.
 */
export async function parseSdnStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes = SDN_MAX_BYTES,
): Promise<SdnParse> {
  const hash = createHash('sha256');
  const decoder = new TextDecoder();
  const found = new Set<string>();
  let date = '';
  let bytes = 0;
  let buf = '';
  let headText = '';
  const scan = (text: string) => {
    let pos = 0;
    for (;;) {
      const i = text.indexOf('<id>', pos);
      if (i < 0) return text.slice(-4);
      const j = text.indexOf('</id>', i);
      if (j < 0) return text.slice(i);
      const m = ID_BLOCK.exec(text.slice(i, j));
      if (m) found.add((m[1] as string).toLowerCase());
      pos = j + 5;
    }
  };
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error(`sanctions list is larger than ${maxBytes} bytes`);
      hash.update(value);
      const piece = decoder.decode(value, { stream: true });
      if (!date && headText.length < 16_384) {
        // the publish date sits in the first lines; looked for in a bounded prefix so a tag split across chunks is found
        headText += piece;
        const m = PUBLISH_DATE.exec(headText);
        if (m) date = `${m[3]}-${m[1]}-${m[2]}`;
      }
      buf = scan(buf + piece);
    }
    scan(buf + decoder.decode());
  } finally {
    reader.releaseLock();
  }
  return { addresses: [...found].sort(), sha256: hash.digest('hex'), date: date || 'unknown', bytes };
}

export const sanctionsDeps = {
  /** The download. Redirects are followed by hand, up to 3, and every hop must be https on a treasury.gov or treas.gov host, or OFAC's published-files bucket. */
  async download(): Promise<ReadableStream<Uint8Array>> {
    let url = SDN_URL;
    for (let hop = 0; hop < 4; hop++) {
      const u = new URL(url);
      if (u.protocol !== 'https:' || !officialHost(u.hostname))
        throw new Error(`SDN download left the official host: ${u.protocol}//${u.hostname}`);
      const res = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(120_000) });
      if (res.status >= 300 && res.status < 400) {
        const next = res.headers.get('location');
        if (!next) throw new Error('SDN redirect without a location');
        url = new URL(next, u).toString();
        continue;
      }
      if (!res.ok || !res.body) throw new Error(`SDN download answered ${res.status}`);
      return res.body;
    }
    throw new Error('SDN download redirected too often');
  },
};

const SET = 'fraud:sdn';
const META = 'fraud:sdn:meta';

export type Snapshot = { date: string; sha256: string; addresses: string[] };
export const snapshotDeps = {
  snapshot: (): Snapshot => snapshotFile as Snapshot,
  exploit: (): string[] =>
    ((exploitFile as { addresses?: string[] }).addresses ?? []).map((a) => a.toLowerCase()),
};

/** Swaps the whole set at once (write a temp key, RENAME), so a reader never sees half a list. */
async function replaceAll(p: { addresses: string[]; sha256: string; date: string }, source: string) {
  const redis = getRedis();
  const tmp = `${SET}:tmp:${crypto.randomUUID()}`;
  for (let i = 0; i < p.addresses.length; i += 1000) await redis.sadd(tmp, ...p.addresses.slice(i, i + 1000));
  await redis
    .multi()
    .rename(tmp, SET)
    .hset(META, {
      sha256: p.sha256,
      date: p.date,
      source,
      count: String(p.addresses.length),
      at: String(Date.now()),
    })
    .exec();
}

/** Runtime settings (config is frozen; tests override these). */
export const sanctionsSettings = {
  maxAgeDays: (): number => config.SANCTIONS_MAX_AGE_DAYS,
  failClosed: (): boolean => config.SANCTIONS_FAIL_CLOSED ?? config.NODE_ENV === 'production',
  maxShrinkPct: (): number => config.SANCTIONS_MAX_SHRINK_PCT,
  /** The worker tries a refresh once the loaded list is this old (and then every tick until one succeeds). */
  refreshAfterHours: 23,
  tickMs: 60 * 60_000,
  now: (): number => Date.now(),
};

type Meta = { sha256?: string; date?: string; source?: string; count?: string; at?: string };
const validDate = (d: string | undefined): d is string => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d);

/**
 * Downloads and parses the official list, then swaps the set. Any failure keeps the previous set and alerts. A list
 * that is empty, older than the loaded one, or smaller than it by more than SANCTIONS_MAX_SHRINK_PCT is refused: a
 * truncated download must never unlist addresses.
 */
export async function refreshSanctions(): Promise<{ count: number; sha256: string }> {
  let parsed: SdnParse;
  try {
    parsed = await parseSdnStream(await sanctionsDeps.download());
    if (parsed.addresses.length === 0) throw new Error('the downloaded list holds no addresses');
  } catch (err) {
    await sendAlert(
      'fraud:sanctions-refresh',
      'warning',
      'Sanctions list refresh failed; screening keeps the previous list. No action unless this repeats for a day.',
      { error: err instanceof Error ? err.message : String(err) },
    );
    throw err;
  }
  const redis = getRedis();
  const [current, meta] = await Promise.all([redis.scard(SET), redis.hgetall(META) as Promise<Meta>]);
  const floor = Math.ceil((current * (100 - sanctionsSettings.maxShrinkPct())) / 100);
  const older = validDate(parsed.date) && validDate(meta.date) && parsed.date < meta.date;
  if (parsed.addresses.length < floor || older) {
    const why = older
      ? `the downloaded list (${parsed.date}) is older than the loaded one (${meta.date})`
      : `the downloaded list has ${parsed.addresses.length} addresses, the loaded one ${current} (more than ${sanctionsSettings.maxShrinkPct()}% fewer)`;
    await sendAlert(
      'fraud:sanctions-shrink',
      'critical',
      'Sanctions list refresh REFUSED: the new list looks truncated or older. Screening keeps the previous list. Check the OFAC file by hand before loading it.',
      { reason: why },
    );
    throw new Error(`sanctions refresh refused: ${why}`);
  }
  await replaceAll(parsed, 'ofac-sdn');
  logger.info(
    { count: parsed.addresses.length, sha256: parsed.sha256, date: parsed.date },
    'sanctions refreshed',
  );
  return { count: parsed.addresses.length, sha256: parsed.sha256 };
}

/**
 * Seeds the set from the committed snapshot when it is empty (first boot, a flushed Redis), and replaces a loaded
 * list whose date is older than the snapshot's (a redeploy with a newer snapshot must reach a populated Redis).
 */
export async function ensureSanctionsLoaded(): Promise<void> {
  const redis = getRedis();
  const s = snapshotDeps.snapshot();
  if ((await redis.scard(SET)) > 0) {
    const meta = (await redis.hgetall(META)) as Meta;
    if (!validDate(s.date) || (validDate(meta.date) && meta.date >= s.date)) return;
    await replaceAll(s, 'snapshot');
    logger.warn(
      { count: s.addresses.length, date: s.date, replaced: meta.date ?? 'unknown' },
      'sanctions set replaced by a newer committed snapshot',
    );
    return;
  }
  await replaceAll(s, 'snapshot');
  logger.warn(
    { count: s.addresses.length, date: s.date },
    'sanctions set seeded from the committed snapshot',
  );
}

export async function isSanctioned(address: string): Promise<boolean> {
  const a = address.toLowerCase();
  if (snapshotDeps.exploit().includes(a)) return true;
  await ensureSanctionsLoaded();
  if (sanctionsSettings.failClosed()) {
    const age = await sanctionsAgeHours();
    if (age === null || age > sanctionsSettings.maxAgeDays() * 24) {
      logger.error({ ageHours: age }, 'sanctions list is stale: quotes refused (fail closed)');
      throw new AppError(
        'NO_CAPACITY',
        'Card ordering is paused while our screening list updates. Please try again later.',
      );
    }
  }
  return (await getRedis().sismember(SET, a)) === 1;
}

/**
 * Hours since the loaded list was current: since its last successful download from OFAC, or since the committed
 * snapshot's date when only the snapshot is loaded. Null when no list is loaded.
 */
export async function sanctionsAgeHours(
  now = sanctionsSettings.now(),
  redis: Pick<ReturnType<typeof getRedis>, 'hgetall'> = getRedis(),
): Promise<number | null> {
  const m = (await redis.hgetall(META)) as Meta;
  if (m.source === 'ofac-sdn' && m.at) return (now - Number(m.at)) / 3_600_000;
  if (validDate(m.date)) return (now - Date.parse(`${m.date}T00:00:00Z`)) / 3_600_000;
  return null;
}

/** One refresh tick: downloads a new list once the loaded one is refreshAfterHours old. Never throws. */
export async function sanctionsPass(): Promise<'refreshed' | 'fresh' | 'failed'> {
  try {
    const age = await sanctionsAgeHours();
    if (age !== null && age < sanctionsSettings.refreshAfterHours) return 'fresh';
    await refreshSanctions();
    return 'refreshed';
  } catch (err) {
    logger.warn({ err: String(err) }, 'sanctions refresh tick failed; the next tick tries again');
    return 'failed';
  }
}

/**
 * The worker's daily refresh: a tick now and every hour; each tick downloads only when the list is a day old, so a
 * failed download is retried hourly (and alerts) while a good list is downloaded once a day. Returns a stop function.
 */
export function startSanctionsRefresh(): () => void {
  void sanctionsPass();
  const t = setInterval(() => void sanctionsPass(), sanctionsSettings.tickMs);
  t.unref?.();
  return () => clearInterval(t);
}
