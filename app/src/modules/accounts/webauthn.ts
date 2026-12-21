import { randomBytes } from 'node:crypto';
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { cose, isoBase64URL, isoCBOR } from '@simplewebauthn/server/helpers';
import { bytesToHex, type Hex, hexToBytes } from 'viem';

// Passkeys (WebAuthn, ES256 / P-256 only): registration and assertion checks with @simplewebauthn/server, plus the
// DER and low-s helpers the on-chain WebAuthn validator needs. Challenges are single use (Redis GETDEL).
import { AppError } from '../../lib/errors';
import { getRedis } from '../../lib/redis';

export type { AuthenticationResponseJSON, RegistrationResponseJSON };

export type PasskeyCredential = {
  credentialId: string /* base64url */;
  pubX: Hex;
  pubY: Hex;
  rpId: string;
  /** Last seen signature counter (0 for authenticators that do not count). */
  counter?: number;
  /**
   * The WebAuthn user handle (user.id, base64url of 32 random bytes) this passkey was registered under. Random per
   * registration: never the label, so two passkeys on one authenticator never replace each other (r1b-access-03).
   */
  userHandle?: string;
};

/** P-256 group order and its half: the validator and our pre-check accept only s <= n/2. */
export const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n; // not-a-key: P-256 group order
export const P256_N_DIV_2 = P256_N / 2n;
/** ES256, the only algorithm the on-chain WebAuthn validator verifies. */
export const ES256 = -7;
export const REGISTRATION_CHALLENGE_TTL_S = 300;

export function isLowS(s: bigint): boolean {
  return s > 0n && s <= P256_N_DIV_2;
}

/** s -> n - s when s is high, so the same signature is accepted by the validator. */
export function normaliseS(s: bigint): bigint {
  return s > P256_N_DIV_2 ? P256_N - s : s;
}

/** Parses a DER ECDSA signature (SEQUENCE { INTEGER r, INTEGER s }). */
export function parseDerSignature(der: Uint8Array): { r: bigint; s: bigint } {
  const fail = () => new AppError('VALIDATION', 'Malformed passkey signature.');
  if (der.length < 8 || der[0] !== 0x30 || der[1] !== der.length - 2) throw fail();
  let i = 2;
  const int = (): bigint => {
    if (der[i] !== 0x02) throw fail();
    const len = der[i + 1] ?? 0;
    if (len < 1 || len > 33 || i + 2 + len > der.length) throw fail();
    const v = BigInt(bytesToHex(der.subarray(i + 2, i + 2 + len)));
    i += 2 + len;
    return v;
  };
  const r = int();
  const s = int();
  if (i !== der.length || r <= 0n || r >= P256_N || s <= 0n || s >= P256_N) throw fail();
  return { r, s };
}

/** DER-encodes (r, s); used by the test authenticator and the high-s tests. */
export function encodeDerSignature(r: bigint, s: bigint): Uint8Array {
  const int = (v: bigint) => {
    let b = hexToBytes(`0x${v.toString(16).padStart(64, '0')}`);
    while (b.length > 1 && b[0] === 0 && (b[1] ?? 0) < 0x80) b = b.subarray(1);
    if ((b[0] ?? 0) >= 0x80) b = Uint8Array.from([0, ...b]);
    return Uint8Array.from([0x02, b.length, ...b]);
  };
  const body = [...int(r), ...int(s)];
  return Uint8Array.from([0x30, body.length, ...body]);
}

/** COSE_Key (EC2, ES256, P-256) for a stored public key. */
export function coseKey(pubX: Hex, pubY: Hex): Uint8Array {
  const m = new Map<number, number | Uint8Array>([
    [cose.COSEKEYS.kty, cose.COSEKTY.EC2],
    [cose.COSEKEYS.alg, ES256],
    [cose.COSEKEYS.crv, cose.COSECRV.P256],
    [cose.COSEKEYS.x, hexToBytes(pubX)],
    [cose.COSEKEYS.y, hexToBytes(pubY)],
  ]);
  return isoCBOR.encode(m);
}

// ---------- single-use challenges (Redis GETDEL) ----------

const challengeKey = (kind: string, challenge: string) => `webauthn:${kind}:${challenge}`;

/** Stores a single-use challenge; `value` rides with it (the registration's user handle). */
export async function storeChallenge(
  kind: 'reg' | 'auth',
  challenge: string,
  ttlSec: number,
  value = '1',
): Promise<void> {
  await getRedis().set(challengeKey(kind, challenge), value, 'EX', ttlSec);
}

/** The value stored with the challenge, once; null when unknown, expired or already used. */
export async function takeChallenge(kind: 'reg' | 'auth', challenge: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(challenge)) return null;
  return getRedis().getdel(challengeKey(kind, challenge));
}

/** True once per issued challenge; false when unknown, expired or already used. */
export async function consumeChallenge(kind: 'reg' | 'auth', challenge: string): Promise<boolean> {
  return (await takeChallenge(kind, challenge)) !== null;
}

/** The challenge the authenticator signed, read from clientDataJSON (not trusted until verified). */
export function challengeOf(resp: { response: { clientDataJSON: string } }): string {
  try {
    const json = JSON.parse(isoBase64URL.toUTF8String(resp.response.clientDataJSON)) as {
      challenge?: unknown;
    };
    return typeof json.challenge === 'string' ? json.challenge : '';
  } catch {
    return '';
  }
}

// ---------- registration ----------

/**
 * Options for navigator.credentials.create. `userHandle` is only the name shown to the person (userName and
 * displayName); user.id is 32 random bytes per registration, kept with the challenge and returned by
 * verifyNewPasskey. `excludeCredentialIds` (passkeys this person already has) makes the authenticator refuse to
 * register a second passkey over one it already holds.
 */
export async function registrationOptions(input: {
  userHandle: string;
  rpId: string;
  rpName: string;
  excludeCredentialIds?: string[];
}): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const userID = new Uint8Array(randomBytes(32));
  const options = await generateRegistrationOptions({
    rpName: input.rpName,
    rpID: input.rpId,
    userName: input.userHandle,
    userDisplayName: input.userHandle,
    userID,
    attestationType: 'none',
    supportedAlgorithmIDs: [ES256],
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    excludeCredentials: [...new Set(input.excludeCredentialIds ?? [])].map((id) => ({ id })),
    timeout: REGISTRATION_CHALLENGE_TTL_S * 1000,
  });
  await storeChallenge(
    'reg',
    options.challenge,
    REGISTRATION_CHALLENGE_TTL_S,
    isoBase64URL.fromBuffer(userID),
  );
  return options;
}

const refused = (why: string) => new AppError('VALIDATION', `Passkey registration refused: ${why}.`);

/** Verifies the attestation (challenge, origin, rpId, ES256 only) and returns the P-256 public key. */
export async function verifyRegistration(
  resp: RegistrationResponseJSON,
  expected: { challenge: string; origin: string | string[]; rpId: string },
): Promise<PasskeyCredential> {
  const origins = Array.isArray(expected.origin) ? expected.origin : [expected.origin];
  if (origins.length === 0) throw refused('no allowed origin configured');
  let verified: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
  try {
    verified = await verifyRegistrationResponse({
      response: resp,
      expectedChallenge: expected.challenge,
      expectedOrigin: origins,
      expectedRPID: expected.rpId,
      requireUserVerification: true,
      supportedAlgorithmIDs: [ES256],
    });
  } catch {
    throw refused('attestation did not verify');
  }
  if (!verified.verified || !verified.registrationInfo) throw refused('attestation did not verify');
  const { credential } = verified.registrationInfo;
  const key = isoCBOR.decodeFirst<Map<number, unknown>>(credential.publicKey);
  const x = key.get(cose.COSEKEYS.x);
  const y = key.get(cose.COSEKEYS.y);
  if (
    key.get(cose.COSEKEYS.kty) !== cose.COSEKTY.EC2 ||
    key.get(cose.COSEKEYS.alg) !== ES256 ||
    key.get(cose.COSEKEYS.crv) !== cose.COSECRV.P256 ||
    !(x instanceof Uint8Array) ||
    !(y instanceof Uint8Array) ||
    x.length !== 32 ||
    y.length !== 32
  ) {
    throw refused('only ES256 P-256 passkeys are supported');
  }
  return {
    credentialId: credential.id,
    pubX: bytesToHex(x),
    pubY: bytesToHex(y),
    rpId: expected.rpId,
    counter: credential.counter,
  };
}

/** 0x04 || x || y, the uncompressed SEC1 point (65 bytes). */
export function uncompressedKey(cred: Pick<PasskeyCredential, 'pubX' | 'pubY'>): Hex {
  return `0x04${cred.pubX.slice(2).padStart(64, '0')}${cred.pubY.slice(2).padStart(64, '0')}`;
}

// ---------- assertion ----------

export async function assertionOptions(
  credentialIds: string[],
  rpId: string,
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return generateAuthenticationOptions({
    rpID: rpId,
    allowCredentials: credentialIds.map((id) => ({ id })),
    userVerification: 'required',
  });
}

export async function verifyAssertion(
  resp: AuthenticationResponseJSON,
  cred: PasskeyCredential,
  expected: { challenge: string; origin: string | string[]; rpId: string },
): Promise<{ counter: number }> {
  if (resp.id !== cred.credentialId)
    throw new AppError('FORBIDDEN', 'This passkey does not belong to the account.');
  let verified: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    verified = await verifyAuthenticationResponse({
      response: resp,
      expectedChallenge: expected.challenge,
      expectedOrigin: expected.origin,
      expectedRPID: expected.rpId,
      requireUserVerification: true,
      credential: {
        id: cred.credentialId,
        publicKey: new Uint8Array(coseKey(cred.pubX, cred.pubY)),
        counter: cred.counter ?? 0,
      },
    });
  } catch {
    throw new AppError('FORBIDDEN', 'The passkey signature did not verify.');
  }
  if (!verified.verified) throw new AppError('FORBIDDEN', 'The passkey signature did not verify.');
  return { counter: verified.authenticationInfo.newCounter };
}
