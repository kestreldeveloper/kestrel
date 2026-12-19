import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { config } from '../../config';
import { closeRedis, getRedis } from '../../lib/redis';
import { cardCountryAllowed, geoSettings } from './geofence';
import { assessCheckout, emailHash } from './index';
import { isSanctioned, parseSdnStream, refreshSanctions, sanctionsDeps } from './sanctions';
import { checkVelocity, recordVelocity } from './velocity';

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

describe('velocity', () => {
  const s = { buyer: CLEAN, emailHash: emailHash('a@b.co'), ip: '203.0.113.7' };
  test('the same email gets at most the daily number of cards; others are unaffected', async () => {
    for (let i = 0; i < config.VELOCITY_CARDS_PER_EMAIL_DAY; i++)
      await recordVelocity({ ...s, buyer: `0x${String(i).padStart(40, '2')}` }, `o${i}`, 10_000_000n);
    expect(await checkVelocity(s, 10_000_000n)).toBe('email_cards');
    expect(await checkVelocity({ ...s, emailHash: emailHash('other@b.co') }, 10_000_000n)).toBeNull();
  });
  test('a wallet over its daily USD is refused; entries older than a day drop out', async () => {
    const old = Date.now() - 25 * 3_600_000;
    await recordVelocity(s, 'big', config.VELOCITY_USD_PER_DAY, old);
    expect(await checkVelocity(s, 1n)).toBeNull();
    await recordVelocity(s, 'big2', config.VELOCITY_USD_PER_DAY);
    expect(await checkVelocity({ ...s, emailHash: emailHash('x@y.co') }, 1n)).toBe('wallet_usd');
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
    expect((await assessCheckout(base)).emailHash).toBe(emailHash('A@B.co '));
  });
});
