import { createDecipheriv, pbkdf2Sync, scryptSync } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { bytesToHex, concat, type Hex, keccak256 } from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';

// The anchorer signs only with an encrypted Web3 v3 keystore (what `cast wallet new <dir>` writes). Its password comes
// from a file only the worker user can read (chmod 600 or 400); the environment carries the two paths and nothing
// secret (config.ts refuses a key or password variable at boot). The decrypted key lives only inside the returned
// viem account: it is never logged, returned as text or written anywhere.

type V3 = {
  address?: string;
  crypto?: V3Crypto;
  Crypto?: V3Crypto;
};
type V3Crypto = {
  cipher: string;
  ciphertext: string;
  cipherparams: { iv: string };
  kdf: string;
  mac: string;
  kdfparams: { dklen: number; salt: string; n?: number; r?: number; p?: number; c?: number; prf?: string };
};

const hex = (s: string) => Buffer.from(s.replace(/^0x/, ''), 'hex');

/** Decrypts a v3 keystore (scrypt or pbkdf2-sha256, aes-128-ctr). Errors never carry the password or the key. */
export function decryptKeystore(json: string, password: string): PrivateKeyAccount {
  let ks: V3;
  try {
    ks = JSON.parse(json) as V3;
  } catch {
    throw new Error('keystore is not JSON');
  }
  const c = ks.crypto ?? ks.Crypto;
  if (!c) throw new Error('keystore has no crypto section');
  if (c.cipher !== 'aes-128-ctr') throw new Error(`unsupported keystore cipher ${c.cipher}`);
  const p = c.kdfparams;
  if (p.dklen !== 32) throw new Error('unsupported keystore dklen');
  const salt = hex(p.salt);
  let dk: Buffer;
  if (c.kdf === 'scrypt') {
    const N = p.n ?? 0;
    const r = p.r ?? 0;
    const pp = p.p ?? 0;
    dk = scryptSync(Buffer.from(password, 'utf8'), salt, p.dklen, {
      N,
      r,
      p: pp,
      maxmem: 256 * N * r + 1024 * 1024,
    });
  } else if (c.kdf === 'pbkdf2') {
    if (p.prf !== 'hmac-sha256') throw new Error(`unsupported keystore prf ${p.prf}`);
    dk = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, p.c ?? 0, p.dklen, 'sha256');
  } else throw new Error(`unsupported keystore kdf ${String(c.kdf)}`);
  const ct = hex(c.ciphertext);
  const mac = keccak256(concat([bytesToHex(dk.subarray(16, 32)), bytesToHex(ct)]));
  if (mac.slice(2).toLowerCase() !== c.mac.replace(/^0x/, '').toLowerCase()) {
    dk.fill(0);
    throw new Error('keystore password is wrong (mac mismatch)');
  }
  const d = createDecipheriv('aes-128-ctr', dk.subarray(0, 16), hex(c.cipherparams.iv));
  const key = Buffer.concat([d.update(ct), d.final()]);
  dk.fill(0);
  let account: PrivateKeyAccount;
  try {
    account = privateKeyToAccount(bytesToHex(key) as Hex);
  } finally {
    key.fill(0);
  }
  if (
    ks.address &&
    account.address.toLowerCase().replace(/^0x/, '') !== ks.address.toLowerCase().replace(/^0x/, '')
  )
    throw new Error('keystore address does not match its key');
  return account;
}

/** A secret file must be a regular file with no group or other permission bits (chmod 600 or 400). */
export function readSecretFile(path: string): string {
  const st = statSync(path);
  if (!st.isFile()) throw new Error(`${path} is not a file`);
  if ((st.mode & 0o077) !== 0) throw new Error(`${path} must be chmod 600 (group or others can read it)`);
  return readFileSync(path, 'utf8');
}

/** The anchorer account from the keystore file and its password file (both chmod 600). */
export function loadAnchorer(keystoreFile: string, passwordFile: string): PrivateKeyAccount {
  const json = readSecretFile(keystoreFile);
  const password = readSecretFile(passwordFile).replace(/\r?\n$/, '');
  return decryptKeystore(json, password);
}
