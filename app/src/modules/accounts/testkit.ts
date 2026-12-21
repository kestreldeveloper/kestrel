// Test-only software WebAuthn authenticator (ES256 or RS256), used by the accounts, auth and orgs tests. Not imported
// by app code.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { isoBase64URL, isoCBOR } from '@simplewebauthn/server/helpers';
import { bytesToHex, type Hex } from 'viem';
import { encodeDerSignature, P256_N, P256_N_DIV_2, parseDerSignature } from './webauthn';

const b64u = (b: Uint8Array) => isoBase64URL.fromBuffer(new Uint8Array(b));
const sha256 = (b: Uint8Array | string) => new Uint8Array(createHash('sha256').update(b).digest());
const u32 = (n: number) => Uint8Array.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);

export type SoftAuthenticator = ReturnType<typeof softAuthenticator>;

export function softAuthenticator(opts: { rpId?: string; origin?: string; alg?: 'ES256' | 'RS256' } = {}) {
  const rpId = opts.rpId ?? 'localhost';
  const origin = opts.origin ?? 'http://localhost:3000';
  const alg = opts.alg ?? 'ES256';
  const keys =
    alg === 'ES256'
      ? generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      : generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = keys.publicKey.export({ format: 'jwk' }) as { x?: string; y?: string; n?: string; e?: string };
  const credentialIdBytes = new Uint8Array(randomBytes(16));
  const credentialId = b64u(credentialIdBytes);
  let counter = 0;

  const cose = (): Uint8Array => {
    const m =
      alg === 'ES256'
        ? new Map<number, number | Uint8Array>([
            [1, 2],
            [3, -7],
            [-1, 1],
            [-2, isoBase64URL.toBuffer(jwk.x ?? '')],
            [-3, isoBase64URL.toBuffer(jwk.y ?? '')],
          ])
        : new Map<number, number | Uint8Array>([
            [1, 3],
            [3, -257],
            [-1, isoBase64URL.toBuffer(jwk.n ?? '')],
            [-2, isoBase64URL.toBuffer(jwk.e ?? '')],
          ]);
    return isoCBOR.encode(m);
  };

  return {
    credentialId,
    pubX: (alg === 'ES256' ? bytesToHex(isoBase64URL.toBuffer(jwk.x ?? '')) : '0x') as Hex,
    pubY: (alg === 'ES256' ? bytesToHex(isoBase64URL.toBuffer(jwk.y ?? '')) : '0x') as Hex,
    register(challenge: string, over: { origin?: string; rpId?: string } = {}): RegistrationResponseJSON {
      const clientData = JSON.stringify({
        type: 'webauthn.create',
        challenge,
        origin: over.origin ?? origin,
        crossOrigin: false,
      });
      const authData = Uint8Array.from([
        ...sha256(over.rpId ?? rpId),
        0x45,
        ...u32(counter),
        ...new Uint8Array(16),
        0,
        credentialIdBytes.length,
        ...credentialIdBytes,
        ...cose(),
      ]);
      const att = isoCBOR.encode(
        new Map<string, unknown>([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', authData],
        ]) as never,
      );
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: {
          clientDataJSON: b64u(new TextEncoder().encode(clientData)),
          attestationObject: b64u(att),
          transports: ['internal'],
        },
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
      };
    },
    /** Signs a challenge. highS forces the s value into the high half (same signature, other form). */
    assert(
      challenge: string,
      over: { highS?: boolean; origin?: string; keepCounter?: boolean } = {},
    ): AuthenticationResponseJSON {
      if (!over.keepCounter) counter++;
      const clientData = new TextEncoder().encode(
        JSON.stringify({
          type: 'webauthn.get',
          challenge,
          origin: over.origin ?? origin,
          crossOrigin: false,
        }),
      );
      const authData = Uint8Array.from([...sha256(rpId), 0x05, ...u32(counter)]);
      let der = new Uint8Array(
        sign('sha256', Uint8Array.from([...authData, ...sha256(clientData)]), {
          key: keys.privateKey,
          dsaEncoding: 'der',
        }),
      );
      if (alg === 'ES256') {
        const { r, s } = parseDerSignature(der);
        const wantHigh = over.highS === true;
        const isHigh = s > P256_N_DIV_2;
        if (wantHigh !== isHigh) der = new Uint8Array(encodeDerSignature(r, P256_N - s));
      }
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: {
          clientDataJSON: b64u(clientData),
          authenticatorData: b64u(authData),
          signature: b64u(der),
        },
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
      };
    },
  };
}
