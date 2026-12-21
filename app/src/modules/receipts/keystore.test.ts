import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mnemonicToAccount } from 'viem/accounts';
import { ConfigError, FORBIDDEN_SECRET_ENV, loadConfig } from '../../config';
import { decryptKeystore, loadAnchorer } from './keystore';
import { encryptKeystore } from './receipts.testkit';
import { anchorerFromConfig } from './worker';

const MNEMONIC = 'test test test test test test test test test test test junk';
const hd = mnemonicToAccount(MNEMONIC, { addressIndex: 51 });
const KEY = hd.getHdKey().privateKey as Uint8Array;
const PASSWORD = 'correct horse battery staple';
const dir = mkdtempSync(join(tmpdir(), 'kestrel-anchorer-'));

function files(mode = 0o600, password = PASSWORD) {
  const ks = join(dir, `ks-${Math.random().toString(36).slice(2)}.json`);
  const pw = `${ks}.pw`;
  writeFileSync(ks, encryptKeystore(KEY, hd.address, PASSWORD));
  writeFileSync(pw, `${password}\n`);
  chmodSync(ks, 0o600);
  chmodSync(pw, mode);
  return { keystore: ks, password: pw };
}

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('anchorer keystore', () => {
  test('opens a v3 scrypt keystore with its password file and gives the key’s address', () => {
    const f = files();
    expect(loadAnchorer(f.keystore, f.password).address).toBe(hd.address);
    expect(anchorerFromConfig(f).account?.address).toBe(hd.address);
  });

  test('refuses a wrong password, a world-readable password file and a missing file, without echoing secrets', () => {
    const wrong = files(0o600, 'not the password');
    const open = files(0o644);
    for (const f of [wrong, open, { keystore: join(dir, 'missing.json'), password: wrong.password }]) {
      const r = anchorerFromConfig(f);
      expect(r.account).toBeNull();
      expect(r.why).not.toContain(PASSWORD);
      expect(r.why).not.toContain('not the password');
    }
    expect(anchorerFromConfig(wrong).why).toContain('mac mismatch');
    expect(anchorerFromConfig(open).why).toContain('chmod 600');
  });

  test('no paths: watch only', () => {
    expect(anchorerFromConfig({ keystore: '', password: '' })).toEqual({
      account: null,
      why: 'ANCHORER_KEYSTORE_FILE or ANCHORER_PASSWORD_FILE is not set',
    });
  });

  test('a keystore whose address field names another account is refused', () => {
    const other = mnemonicToAccount(MNEMONIC, { addressIndex: 52 }).address;
    expect(() => decryptKeystore(encryptKeystore(KEY, other, PASSWORD), PASSWORD)).toThrow('does not match');
  });
});

describe('config', () => {
  test('an anchorer key, seed or password in the environment stops the boot (names only)', () => {
    for (const k of [
      'ANCHORER_PRIVATE_KEY',
      'ANCHORER_PRIVATEKEY',
      'ANCHOR_MNEMONIC',
      'ANCHORER_KEYSTORE_PASSWORD',
      'RECEIPT_ANCHOR_SEED',
    ])
      expect(FORBIDDEN_SECRET_ENV.test(k)).toBe(true);
    for (const k of [
      'ANCHORER_KEYSTORE_FILE',
      'ANCHORER_PASSWORD_FILE',
      'ANCHOR_LAG_SEC',
      'RECEIPT_ANCHOR_ADDRESS',
    ])
      expect(FORBIDDEN_SECRET_ENV.test(k)).toBe(false);
    let err: unknown;
    try {
      loadConfig({ ...process.env, ANCHORER_PRIVATE_KEY: 'x' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).variables).toEqual(['ANCHORER_PRIVATE_KEY']);
    expect((err as Error).message).not.toContain('=x');
    // empty is not a leak (a commented env line exported blank)
    expect(() => loadConfig({ ...process.env, ANCHORER_PRIVATE_KEY: '' })).not.toThrow();
  });
});
