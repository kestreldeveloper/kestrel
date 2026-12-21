import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { AppError } from '../../lib/errors';

// Where a webhook may be sent (SSRF rules). The URL must be https on port 443 with no user name or password, and every
// address its host name resolves to must be public: no private, loopback, link-local, CGNAT, multicast, reserved,
// documentation or cloud metadata address, in IPv4 or IPv6 (IPv4-mapped and other embeddings are checked as IPv4).
// The check runs when the endpoint is saved AND before every delivery; the delivery then connects to the address
// that was checked (pinned), so a DNS answer that changes between the check and the request cannot redirect it.

export type ResolvedAddress = { address: string; family: 4 | 6 };

/** DNS lookup (tests replace it so no real resolver is used). */
export const ssrfDeps = {
  lookup: async (host: string): Promise<ResolvedAddress[]> => {
    const rows = await dnsLookup(host, { all: true, verbatim: true });
    return rows.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
  },
};

export class BlockedDestination extends Error {
  constructor(public readonly why: string) {
    super(`webhook destination refused: ${why}`);
    this.name = 'BlockedDestination';
  }
}

function v4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

const V4_BLOCKED: [string, number][] = [
  ['0.0.0.0', 8], // this network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT (also a cloud metadata address, 100.100.100.200)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (cloud metadata 169.254.169.254)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.31.196.0', 24], // AS112
  ['192.52.193.0', 24], // AMT
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['192.175.48.0', 24], // AS112
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, and broadcast
];
const V4_RANGES = V4_BLOCKED.map(([base, bits]) => {
  const b = v4ToInt(base) as number;
  const size = 2 ** (32 - bits);
  return { start: b, end: b + size - 1 };
});

/** True for a public IPv4 address. */
export function isPublicV4(ip: string): boolean {
  const n = v4ToInt(ip);
  if (n === null) return false;
  return !V4_RANGES.some((r) => n >= r.start && n <= r.end);
}

/** Parses an IPv6 address (with an optional embedded IPv4 tail) into 16 bytes, or null. */
function v6Bytes(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(':');
  if (s.slice(lastColon + 1).includes('.')) {
    const v4 = v4ToInt(s.slice(lastColon + 1));
    if (v4 === null) return null;
    tail = [(v4 >>> 24) & 255, (v4 >>> 16) & 255, (v4 >>> 8) & 255, v4 & 255];
    s = `${s.slice(0, lastColon + 1)}${tail.length ? '0:0' : ''}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (h: string) => (h === '' ? [] : h.split(':'));
  const head = parse(halves[0] ?? '');
  const rest = halves.length === 2 ? parse(halves[1] ?? '') : [];
  const groupsNeeded = 8;
  const fill = halves.length === 2 ? groupsNeeded - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== groupsNeeded)) return null;
  const groups = [...head, ...Array(fill).fill('0'), ...rest];
  if (groups.length !== groupsNeeded) return null;
  const bytes: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const v = Number.parseInt(g, 16);
    bytes.push(v >> 8, v & 255);
  }
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
}

const startsWith = (b: number[], prefix: number[], bits: number): boolean => {
  for (let i = 0; i < bits; i++) {
    const byte = i >> 3;
    const mask = 0x80 >> (i & 7);
    if (((b[byte] ?? 0) & mask) !== ((prefix[byte] ?? 0) & mask)) return false;
  }
  return true;
};
const hex = (s: string) => v6Bytes(s) as number[];
const V6_GLOBAL = hex('2000::');
const V6_BLOCKED_IN_GLOBAL: [number[], number][] = [
  [hex('2001::'), 23], // IETF protocol assignments (Teredo, benchmarking, ORCHID, ...)
  [hex('2001:db8::'), 32], // documentation
  [hex('2002::'), 16], // 6to4 (embeds an IPv4 address)
  [hex('3fff::'), 20], // documentation
];
const V4_MAPPED = hex('::ffff:0:0');

/** True for a public IPv6 address: global unicast (2000::/3) minus special ranges; IPv4-mapped is judged as IPv4. */
export function isPublicV6(ip: string): boolean {
  const b = v6Bytes(ip);
  if (!b) return false;
  if (startsWith(b, V4_MAPPED, 96)) return isPublicV4(b.slice(12).join('.'));
  if (!startsWith(b, V6_GLOBAL, 3)) return false; // loopback, unspecified, ULA (incl. fd00:ec2::254), link-local, multicast, NAT64, ...
  return !V6_BLOCKED_IN_GLOBAL.some(([p, bits]) => startsWith(b, p, bits));
}

export function isPublicAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return isPublicV4(ip);
  if (kind === 6) return isPublicV6(ip);
  return false;
}

const BLOCKED_NAMES = /(^|\.)(localhost|local|internal|localdomain|home\.arpa|in-addr\.arpa|ip6\.arpa)$/i;

/** The URL checks that need no DNS. Returns the parsed URL; throws BlockedDestination. */
export function checkUrlShape(raw: string): URL {
  if (raw.length > 2048) throw new BlockedDestination('url_too_long');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new BlockedDestination('invalid_url');
  }
  if (u.protocol !== 'https:') throw new BlockedDestination('not_https');
  if (u.username || u.password) throw new BlockedDestination('credentials_in_url');
  if (u.port !== '' && u.port !== '443') throw new BlockedDestination('port_not_443');
  if (u.hash) throw new BlockedDestination('fragment_in_url');
  const host = hostOf(u);
  if (!host) throw new BlockedDestination('no_host');
  if (isIP(host)) {
    if (!isPublicAddress(host)) throw new BlockedDestination('private_address');
  } else if (BLOCKED_NAMES.test(host.replace(/\.$/, '')) || !host.includes('.')) {
    throw new BlockedDestination('private_name');
  }
  return u;
}

/** The host without IPv6 brackets. */
export function hostOf(u: URL): string {
  return u.hostname.replace(/^\[(.*)\]$/, '$1');
}

/**
 * Resolves the host and returns the address to connect to. Every answer must be public (one private answer refuses
 * the whole name, so a mixed answer cannot be used to reach an internal host).
 */
export async function resolvePublic(u: URL): Promise<ResolvedAddress> {
  const host = hostOf(u);
  const kind = isIP(host);
  if (kind) {
    if (!isPublicAddress(host)) throw new BlockedDestination('private_address');
    return { address: host, family: kind === 6 ? 6 : 4 };
  }
  let answers: ResolvedAddress[];
  try {
    answers = await ssrfDeps.lookup(host);
  } catch {
    throw new BlockedDestination('dns_failed');
  }
  if (!answers.length) throw new BlockedDestination('dns_empty');
  for (const a of answers) if (!isPublicAddress(a.address)) throw new BlockedDestination('private_address');
  return answers[0] as ResolvedAddress;
}

/** What POST /webhooks runs: shape + DNS. Refusals are VALIDATION errors that name the rule, never an address. */
export async function assertDeliverableUrl(raw: string): Promise<URL> {
  try {
    const u = checkUrlShape(raw);
    await resolvePublic(u);
    return u;
  } catch (e) {
    if (e instanceof BlockedDestination)
      throw new AppError('VALIDATION', MESSAGES[e.why] ?? 'This URL is not allowed.', 400, { rule: e.why });
    throw e;
  }
}

const MESSAGES: Record<string, string> = {
  invalid_url: 'Send a valid URL.',
  url_too_long: 'The URL is too long.',
  not_https: 'Webhook URLs must use https.',
  credentials_in_url: 'Do not put a user name or password in the URL.',
  port_not_443: 'Webhook URLs must use port 443.',
  fragment_in_url: 'Remove the #fragment from the URL.',
  no_host: 'The URL has no host name.',
  private_name: 'The host name is not a public name.',
  private_address: 'The host name resolves to a private or reserved address.',
  dns_failed: 'The host name does not resolve.',
  dns_empty: 'The host name does not resolve.',
};
