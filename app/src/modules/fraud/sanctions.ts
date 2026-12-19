import { createHash } from 'node:crypto';
import exploitFile from '../../../data/sanctions/exploit.json';
import snapshotFile from '../../../data/sanctions/sdn-evm.json';
import { sendAlert } from '../../lib/alerts';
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

/** Downloads and parses the official list, then swaps the set. Any failure keeps the previous set and alerts. */
export async function refreshSanctions(): Promise<{ count: number; sha256: string }> {
  try {
    const parsed = await parseSdnStream(await sanctionsDeps.download());
    if (parsed.addresses.length === 0) throw new Error('the downloaded list holds no addresses');
    await replaceAll(parsed, 'ofac-sdn');
    logger.info(
      { count: parsed.addresses.length, sha256: parsed.sha256, date: parsed.date },
      'sanctions refreshed',
    );
    return { count: parsed.addresses.length, sha256: parsed.sha256 };
  } catch (err) {
    await sendAlert(
      'fraud:sanctions-refresh',
      'warning',
      'sanctions refresh failed; the previous list stays',
      {
        error: err instanceof Error ? err.message : String(err),
      },
    );
    throw err;
  }
}

/** Seeds the set from the committed snapshot when it is empty (first boot, a flushed Redis). */
export async function ensureSanctionsLoaded(): Promise<void> {
  if ((await getRedis().scard(SET)) > 0) return;
  const s = snapshotDeps.snapshot();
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
  return (await getRedis().sismember(SET, a)) === 1;
}

/** Hours since the last successful refresh (null when only the snapshot is loaded). */
export async function sanctionsAgeHours(now = Date.now()): Promise<number | null> {
  const m = await getRedis().hgetall(META);
  if (m.source !== 'ofac-sdn' || !m.at) return null;
  return (now - Number(m.at)) / 3_600_000;
}
