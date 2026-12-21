import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { config } from '../../config';
import { closeRedis, getRedis } from '../../lib/redis';
import { cardCountryAllowed, geoSettings } from './geofence';
import { assessCheckout, emailHash } from './index';
import { isSanctioned, parseSdnStream, refreshSanctions, sanctionsDeps } from './sanctions';
import {
  emailWindowId,
  ipWindowId,
  reserveCards,
  velocityEmail,
  velocityKey,
  velocitySettings,
  windowUsage,
} from './velocity';

const LISTED = '0x0330070fd38ec3bb94f58fa55d40368271e9e54a';
const CLEAN = '0x1111111111111111111111111111111111111111';
const stream = (s: string) => new Response(s).body as ReadableStream<Uint8Array>;
const SDN = `<sdnList><publshInformation><Publish_Date>12/18/2026</Publish_Date></publshInformation>
<id><idType>Digital Currency Address - ETH</idType><idNumber>0xAbCdEf0000000000000000000000000000000001</idNumber></id>
<id><idType>Digital Currency Address - XBT</idType><idNumber>bc1qnotanevmaddress</idNumber></id>
<id><idType>Digital Currency Address - USDT</idType><idNumber>0xabcdef0000000000000000000000000000000002</idNumber></id></sdnList>`;

beforeEach(async () => {
  const keys = await getRedis().keys('fraud:*');
  if (keys.length) await getRedis().del(...keys);
});
afterAll(closeRedis);

describe('sanctions', () => {
  const realDownload = sanctionsDeps.download;
  afterEach(() => {
    sanctionsDeps.download = realDownload;
  });
  test('the parser keeps only EVM addresses, lowercased, with the publish date', async () => {
    const p = await parseSdnStream(stream(SDN));
    expect(p.addresses).toEqual([
      '0xabcdef0000000000000000000000000000000001',
      '0xabcdef0000000000000000000000000000000002',
    ]);
    expect(p.date).toBe('2026-12-18');
    await expect(parseSdnStream(stream(SDN), 10)).rejects.toThrow('larger than');
  });
  test('an empty set is seeded from the committed snapshot, so screening never runs empty', async () => {
    expect(await isSanctioned(LISTED)).toBe(true);
    expect(await isSanctioned(LISTED.toUpperCase().replace('0X', '0x'))).toBe(true);
    expect(await isSanctioned(CLEAN)).toBe(false);
  });
  test('a refresh swaps the whole set; a failed refresh keeps the old one', async () => {
    sanctionsDeps.download = async () => stream(SDN);
    await refreshSanctions();
    expect(await isSanctioned('0xabcdef0000000000000000000000000000000002')).toBe(true);
    expect(await isSanctioned(LISTED)).toBe(false);
    sanctionsDeps.download = async () => stream('<sdnList></sdnList>');
    await expect(refreshSanctions()).rejects.toThrow('no addresses');
    expect(await isSanctioned('0xabcdef0000000000000000000000000000000002')).toBe(true);
  });
});

describe('country gate', () => {
  test('sanctioned and blocked countries are refused; unknown follows fail-closed', () => {
    expect(cardCountryAllowed('IR')).toBe(false);
    expect(cardCountryAllowed('RU')).toBe(false);
    expect(cardCountryAllowed('CA')).toBe(true);
    const was = geoSettings.cardFailClosed;
    geoSettings.cardFailClosed = true;
    expect(cardCountryAllowed(null)).toBe(false);
    geoSettings.cardFailClosed = false;
    expect(cardCountryAllowed(null)).toBe(true);
    geoSettings.cardFailClosed = was;
  });
});

describe('velocity reservations', () => {
  const card = (email: string, micros = 10_000_000n) => ({ micros, email });
  const s = { buyer: CLEAN, ip: '203.0.113.7' };
  test('the same email gets at most the daily number of cards; others are unaffected', async () => {
    for (let i = 0; i < config.VELOCITY_CARDS_PER_EMAIL_DAY; i++)
      await (
        await reserveCards({
          buyer: `0x${String(i).padStart(40, '2')}`,
          ip: `198.51.100.${i}`,
          cards: [card('a@b.co')],
        })
      ).commit([`o${i}`]);
    await expect(reserveCards({ ...s, cards: [card('a@b.co')] })).rejects.toThrow('Daily card limit');
    await expect(reserveCards({ ...s, cards: [card('A+promo@B.co ')] })).rejects.toThrow('Daily card limit');
    await (await reserveCards({ ...s, cards: [card('other@b.co')] })).release();
  });
  test('a wallet over its daily USD is refused; a released reservation counts nothing', async () => {
    const h = await reserveCards({ ...s, cards: [card('x@y.co', config.VELOCITY_USD_PER_DAY)] });
    await expect(reserveCards({ ...s, cards: [card('z@y.co', 1n)] })).rejects.toThrow('Daily card limit');
    await h.release();
    await (await reserveCards({ ...s, cards: [card('z@y.co', 1n)] })).commit(['o1']);
    expect((await windowUsage(velocityKey('w', CLEAN))).n).toBe(1);
  });
  test('a multi-card reservation is all or nothing', async () => {
    const many = Array.from({ length: config.VELOCITY_CARDS_PER_DAY + 1 }, (_, i) => card(`r${i}@b.co`, 1n));
    await expect(reserveCards({ ...s, cards: many })).rejects.toThrow('Daily card limit');
    for (const k of [
      velocityKey('w', CLEAN),
      velocityKey('i', ipWindowId(s.ip)),
      velocityKey('e', emailWindowId('r0@b.co')),
    ])
      expect((await windowUsage(k)).n).toBe(0);
  });
  test('a reservation neither committed nor released expires after the hold; committing it then is refused', async () => {
    const realNow = velocitySettings.now;
    const t0 = Date.now();
    try {
      velocitySettings.now = () => t0;
      const many = Array.from({ length: config.VELOCITY_CARDS_PER_DAY }, (_, i) => card(`h${i}@b.co`, 1n));
      const h = await reserveCards({ ...s, cards: many });
      await expect(reserveCards({ ...s, cards: [card('late@b.co', 1n)] })).rejects.toThrow(
        'Daily card limit',
      );
      velocitySettings.now = () => t0 + velocitySettings.holdMs() + 1;
      await expect(h.commit(many.map((_, i) => `o${i}`))).rejects.toThrow('took too long');
      await (await reserveCards({ ...s, cards: [card('late@b.co', 1n)] })).commit(['o-late']);
      expect((await windowUsage(velocityKey('w', CLEAN))).n).toBe(1);
    } finally {
      velocitySettings.now = realNow;
    }
  });
  test('email and network keys: +tags and case fold, an IPv6 /64 is one network', () => {
    expect(velocityEmail(' Ana+x@Example.COM')).toBe('ana@example.com');
    expect(ipWindowId('2001:db8:1:2::1')).toBe(ipWindowId('2001:db8:1:2:ffff::9'));
    expect(ipWindowId('2001:db8:1:2::1')).not.toBe(ipWindowId('2001:db8:1:3::1'));
    expect(ipWindowId('::ffff:203.0.113.7')).toBe(ipWindowId('203.0.113.7'));
  });
});

describe('assessCheckout', () => {
  const base = {
    buyer: CLEAN,
    recipientEmail: 'a@b.co',
    ip: '203.0.113.7',
    country: 'CA',
    amountMicros: 50_000_000n,
  };
  test('a listed wallet and a blocked country are refused with plain words', async () => {
    await expect(assessCheckout({ ...base, buyer: LISTED })).rejects.toThrow('cannot be used');
    await expect(assessCheckout({ ...base, country: 'KP' })).rejects.toThrow('your region');
    await assessCheckout(base);
    expect(emailHash('a@b.co')).toBe(emailHash('A@B.co '));
  });
});
