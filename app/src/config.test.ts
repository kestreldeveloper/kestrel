import { describe, expect, test } from 'bun:test';
import { ConfigError, loadConfig } from './config';

// KESTREL_ENV=sandbox marks the separate developer instance. Every setting that would let it touch real money, real
// orders or a real Provider account stops the boot, and the live instance refuses the setting.
const SANDBOX = {
  NODE_ENV: 'production',
  KESTREL_ENV: 'sandbox',
  CHAIN_ID: '46630',
  PROVIDER_MODE: 'mock',
  DATABASE_URL: 'postgres://kestrel_sandbox:pw@127.0.0.1:5432/kestrel_sandbox',
  REDIS_URL: 'redis://127.0.0.1:6379/1',
};
const problems = (env: Record<string, string>): string => {
  try {
    loadConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) return e.message;
    throw e;
  }
  return '';
};

describe('KESTREL_ENV', () => {
  test('defaults to live, and a full sandbox setup loads', () => {
    expect(loadConfig({}).config.KESTREL_ENV).toBe('live');
    expect(loadConfig(SANDBOX).config.KESTREL_ENV).toBe('sandbox');
    expect(problems({ ...SANDBOX, PROVIDER_API_KEY: 'sk_test_abc' })).toBe('');
  });
  test('mainnet refuses the sandbox setting, and so does a local fork', () => {
    for (const CHAIN_ID of ['4663', '31337'])
      expect(problems({ ...SANDBOX, CHAIN_ID })).toMatch(/KESTREL_ENV.*CHAIN_ID/);
    // the default chain is mainnet: leaving it out refuses too
    const { CHAIN_ID: _, ...noChain } = SANDBOX;
    expect(problems(noChain)).toContain('CHAIN_ID');
  });
  test.each([
    ['PROVIDER_MODE', 'live'],
    ['PROVIDER_LIVE_WRITES', 'true'],
    ['PROVIDER_API_KEY', 'sk_live_abc'],
    ['PROVIDER_API_KEY', 'a-key-of-unknown-kind'],
    ['PROVIDER_API_SECRET', 'whatever'],
    ['RECEIPT_ANCHOR_ADDRESS', '0x1111111111111111111111111111111111111111'],
    ['ANCHORER_KEYSTORE_FILE', '/etc/kestrel/anchorer.json'],
    ['DATABASE_URL', 'postgres://kestrel:pw@127.0.0.1:5432/kestrel'],
    ['DATABASE_URL', 'postgres://kestrel_sandbox:pw@127.0.0.1:5432/kestrel'],
    ['REDIS_URL', 'redis://127.0.0.1:6379/0'],
    ['REDIS_URL', 'redis://127.0.0.1:6379'],
  ])('a sandbox with %s=%s does not boot, and the error never prints the value', (name, value) => {
    const said = problems({ ...SANDBOX, [name]: value });
    expect(said).toContain(name);
    if (name !== 'PROVIDER_LIVE_WRITES' && name !== 'PROVIDER_MODE') expect(said).not.toContain(value);
  });
});
