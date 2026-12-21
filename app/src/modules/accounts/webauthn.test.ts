import { afterAll, describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { decodeAbiParameters } from 'viem';
import { closeRedis } from '../../lib/redis';
import { softAuthenticator } from './testkit';
import { assertLowS, webauthnSignature } from './userop';
import {
  challengeOf,
  consumeChallenge,
  encodeDerSignature,
  isLowS,
  normaliseS,
  P256_N,
  P256_N_DIV_2,
  parseDerSignature,
  registrationOptions,
  uncompressedKey,
  verifyAssertion,
  verifyRegistration,
} from './webauthn';

afterAll(closeRedis);

const ORIGINS = ['http://localhost:3000'];
const RP = 'localhost';

describe('registration', () => {
  test('accepts a good ES256 attestation and returns the P-256 key', async () => {
    const auth = softAuthenticator();
    const opts = await registrationOptions({ userHandle: 'u1', rpId: RP, rpName: 'Kestrel' });
    expect(opts.pubKeyCredParams.map((p) => p.alg)).toEqual([-7]);
    const cred = await verifyRegistration(auth.register(opts.challenge), {
      challenge: opts.challenge,
      origin: ORIGINS,
      rpId: RP,
    });
    expect(cred.pubX).toBe(auth.pubX);
    expect(cred.pubY).toBe(auth.pubY);
    expect(cred.credentialId).toBe(auth.credentialId);
    expect(uncompressedKey(cred)).toMatch(/^0x04[0-9a-f]{128}$/);
  });

  test('rejects wrong origin, wrong rpId, wrong challenge, RS256', async () => {
    const auth = softAuthenticator();
    const opts = await registrationOptions({ userHandle: 'u2', rpId: RP, rpName: 'Kestrel' });
    const expected = { challenge: opts.challenge, origin: ORIGINS, rpId: RP };
    await expect(
      verifyRegistration(auth.register(opts.challenge, { origin: 'https://evil.example' }), expected),
    ).rejects.toThrow(/refused/);
    await expect(
      verifyRegistration(auth.register(opts.challenge, { rpId: 'evil.example' }), expected),
    ).rejects.toThrow(/refused/);
    await expect(
      verifyRegistration(auth.register('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), expected),
    ).rejects.toThrow(/refused/);
    const rsa = softAuthenticator({ alg: 'RS256' });
    await expect(verifyRegistration(rsa.register(opts.challenge), expected)).rejects.toThrow(/refused/);
    // and with no allowed origin configured nothing registers
    await expect(
      verifyRegistration(auth.register(opts.challenge), { ...expected, origin: [] }),
    ).rejects.toThrow(/refused/);
  });
});

describe('challenges', () => {
  test('challenge replay refused', async () => {
    const opts = await registrationOptions({ userHandle: 'u3', rpId: RP, rpName: 'Kestrel' });
    const resp = softAuthenticator().register(opts.challenge);
    expect(challengeOf(resp)).toBe(opts.challenge);
    expect(await consumeChallenge('reg', opts.challenge)).toBe(true);
    expect(await consumeChallenge('reg', opts.challenge)).toBe(false);
    expect(await consumeChallenge('reg', 'never-issued-challenge-xyz')).toBe(false);
  });

  test('registration challenge expires in 300 s', async () => {
    const { getRedis } = await import('../../lib/redis');
    const opts = await registrationOptions({ userHandle: 'u4', rpId: RP, rpName: 'Kestrel' });
    const ttl = await getRedis().ttl(`webauthn:reg:${opts.challenge}`);
    expect(ttl).toBeGreaterThan(290);
    expect(ttl).toBeLessThanOrEqual(300);
  });
});

describe('low s', () => {
  test('high-s refused, normalised passes', async () => {
    const auth = softAuthenticator();
    const challenge = 'q2V5LXRvLXNpZ24tdGhpcy1vcGVyYXRpb24tMzJieXRlcw';
    const high = auth.assert(challenge, { highS: true });
    const { s: rawS } = parseDerSignature(Buffer.from(high.response.signature, 'base64url'));
    expect(isLowS(rawS)).toBe(false);
    // the encoder normalises, so the sent signature is low-s
    const sig = webauthnSignature(high, true);
    const s = decodeAbiParameters(
      [
        { type: 'bytes' },
        { type: 'string' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'bool' },
      ],
      sig,
    )[4];
    expect(s).toBe(P256_N - rawS);
    expect(() => assertLowS(sig)).not.toThrow();
    // a hand-built high-s signature is refused before sending
    const { encodeAbiParameters } = await import('viem');
    const bad = encodeAbiParameters(
      [
        { type: 'bytes' },
        { type: 'string' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'bool' },
      ],
      ['0x00', '{}', 0n, 1n, rawS, true],
    );
    expect(() => assertLowS(bad)).toThrow(/high s/);
    // both forms verify off chain (WebCrypto accepts either), which is why the pre-check exists
    const cred = { credentialId: auth.credentialId, pubX: auth.pubX, pubY: auth.pubY, rpId: RP };
    await expect(
      verifyAssertion(high, cred, { challenge, origin: ORIGINS, rpId: RP }),
    ).resolves.toBeDefined();
  });

  test('isLowS fuzz', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: P256_N - 1n }), (s) => {
        expect(isLowS(s)).toBe(s <= P256_N_DIV_2);
        expect(isLowS(normaliseS(s))).toBe(true);
        expect(normaliseS(normaliseS(s))).toBe(normaliseS(s));
      }),
      { numRuns: 2000 },
    );
    expect(isLowS(0n)).toBe(false);
    expect(isLowS(P256_N_DIV_2)).toBe(true);
    expect(isLowS(P256_N_DIV_2 + 1n)).toBe(false);
  });

  test('DER round trip fuzz', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: P256_N - 1n }),
        fc.bigInt({ min: 1n, max: P256_N - 1n }),
        (r, s) => {
          expect(parseDerSignature(encodeDerSignature(r, s))).toEqual({ r, s });
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('assertion', () => {
  test('wrong challenge or other credential refused', async () => {
    const auth = softAuthenticator();
    const cred = { credentialId: auth.credentialId, pubX: auth.pubX, pubY: auth.pubY, rpId: RP };
    const a = auth.assert('Y2hhbGxlbmdlLW9uZS1mb3ItdGhlLXRlc3Q');
    await expect(
      verifyAssertion(a, cred, { challenge: 'b3RoZXItY2hhbGxlbmdl', origin: ORIGINS, rpId: RP }),
    ).rejects.toThrow();
    const other = softAuthenticator();
    const b = other.assert('Y2hhbGxlbmdlLW9uZS1mb3ItdGhlLXRlc3Q');
    await expect(
      verifyAssertion(b, cred, {
        challenge: 'Y2hhbGxlbmdlLW9uZS1mb3ItdGhlLXRlc3Q',
        origin: ORIGINS,
        rpId: RP,
      }),
    ).rejects.toThrow();
    const ok = await verifyAssertion(auth.assert('Y2hhbGxlbmdlLW9uZS1mb3ItdGhlLXRlc3Q'), cred, {
      challenge: 'Y2hhbGxlbmdlLW9uZS1mb3ItdGhlLXRlc3Q',
      origin: ORIGINS,
      rpId: RP,
    });
    expect(ok.counter).toBeGreaterThan(0);
  });
});
