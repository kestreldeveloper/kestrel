import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { decodeFunctionData, toFunctionSelector, toHex } from 'viem';
import { closeRedis, getRedis } from '../../lib/redis';
import type { Bundler } from './bundler';
import {
  accountInitData,
  accountSettings,
  authenticatorIdHash,
  initCode,
  KERNEL_FACTORY,
  kernelAccountAbi,
  kernelFactoryAbi,
  predictAddress,
} from './kernel';
import { prepareUserOp, setAccountsDeps, submitUserOp } from './service';
import { releaseSponsor, reserveSponsor, sponsoredToday, sponsorSettings, usdMicrosOf } from './sponsor';
import { softAuthenticator } from './testkit';
import { hashChallenge } from './userop';

const VALIDATOR = '0x7ab16Ff354AcB328452F1D445b3Ddee9a91e9e69' as const;
const SENDER = '0x5Ed9Cf6659Abb92fa7f3347BE87A71f4979976ec' as const;
const credOf = (a: ReturnType<typeof softAuthenticator>) => ({
  credentialId: a.credentialId,
  pubX: a.pubX,
  pubY: a.pubY,
  rpId: 'localhost',
});

afterAll(closeRedis);

describe('kernel v3.1 account', () => {
  const realEnabled = accountSettings.enabled;
  afterEach(() => {
    accountSettings.enabled = realEnabled;
  });

  test('initialize has the 5-argument v3.1 selector seen in the deployed bytecode', () => {
    const fn = kernelAccountAbi.find((x) => x.type === 'function' && x.name === 'initialize');
    expect(fn && toFunctionSelector(fn)).toBe('0x3c3b752b');
  });

  test('init data: root validator 0x01||validator, no hook, (x, y, keccak(credentialId))', () => {
    const cred = credOf(softAuthenticator());
    const d = decodeFunctionData({ abi: kernelAccountAbi, data: accountInitData(cred, VALIDATOR) });
    expect(d.functionName).toBe('initialize');
    const [root, hook, vdata, hookData, cfg] = d.args as readonly [
      string,
      string,
      string,
      string,
      readonly string[],
    ];
    expect(root.toLowerCase()).toBe(`0x01${VALIDATOR.slice(2).toLowerCase()}`);
    expect(hook).toBe('0x0000000000000000000000000000000000000000');
    expect(vdata.toLowerCase()).toContain(cred.pubX.slice(2).toLowerCase());
    expect(vdata.toLowerCase()).toContain(authenticatorIdHash(cred.credentialId).slice(2));
    expect(hookData).toBe('0x');
    expect(cfg).toEqual([]);
    const ic = initCode(cred, 0n, VALIDATOR);
    expect(ic.factory).toBe(KERNEL_FACTORY);
    expect(decodeFunctionData({ abi: kernelFactoryAbi, data: ic.factoryData }).functionName).toBe(
      'createAccount',
    );
  });

  test('predictAddress asks the factory; the default validator is refused while accounts are off', async () => {
    const cred = credOf(softAuthenticator());
    const seen: unknown[] = [];
    const client = {
      readContract: async (args: unknown) => {
        seen.push(args);
        return SENDER;
      },
    } as never;
    expect(await predictAddress(client, cred, 7n, VALIDATOR)).toBe(SENDER);
    const a = seen[0] as { address: string; functionName: string; args: [string, string] };
    expect(a.address).toBe(KERNEL_FACTORY);
    expect(a.functionName).toBe('getAddress');
    expect(a.args[1]).toBe(toHex(7n, { size: 32 }));
    await expect(predictAddress(client, cred, -1n, VALIDATOR)).rejects.toThrow();
    accountSettings.enabled = () => false;
    await expect(predictAddress(client, cred, 0n)).rejects.toThrow('not switched on');
  });
});

describe('sponsorship caps', () => {
  const real = { ...sponsorSettings };
  beforeEach(async () => {
    const keys = await getRedis().keys('sponsor:*');
    if (keys.length) await getRedis().del(...keys);
    sponsorSettings.enabled = () => true;
    sponsorSettings.dailyMicros = () => 1_000_000n; // 1 USD a day
    sponsorSettings.maxOpMicros = () => 400_000n;
    sponsorSettings.perOrgDailyOps = () => 2;
  });
  afterEach(() => Object.assign(sponsorSettings, real));

  const PRICE = 3_000_00000000n; // 3000 USD per ETH, 8 decimals

  test('wei to USD micros rounds up', () => {
    expect(usdMicrosOf(10n ** 18n, PRICE)).toBe(3_000_000_000n);
    expect(usdMicrosOf(1n, PRICE)).toBe(1n);
    expect(usdMicrosOf(0n, PRICE)).toBe(0n);
  });

  test('off by default, no price, or an op over the per-op cap: not sponsored', async () => {
    sponsorSettings.enabled = real.enabled;
    expect(await reserveSponsor({ orgId: 'o', maxCostWei: 10n ** 12n, ethUsdPrice8: PRICE })).toEqual({
      ok: false,
      reason: 'off',
    });
    sponsorSettings.enabled = () => true;
    expect((await reserveSponsor({ orgId: 'o', maxCostWei: 1n, ethUsdPrice8: null })).ok).toBe(false);
    const big = (500_000n * 10n ** 20n) / PRICE; // 0.5 USD
    expect(await reserveSponsor({ orgId: 'o', maxCostWei: big, ethUsdPrice8: PRICE })).toEqual({
      ok: false,
      reason: 'op_cost',
    });
  });

  test('daily budget and per-org op count hold; a release gives the budget back', async () => {
    const op = (300_000n * 10n ** 20n) / PRICE; // 0.30 USD
    const a = await reserveSponsor({ orgId: 'a', maxCostWei: op, ethUsdPrice8: PRICE });
    const b = await reserveSponsor({ orgId: 'a', maxCostWei: op, ethUsdPrice8: PRICE });
    expect(a.ok && b.ok).toBe(true);
    expect(await reserveSponsor({ orgId: 'a', maxCostWei: op, ethUsdPrice8: PRICE })).toEqual({
      ok: false,
      reason: 'per_org',
    });
    const c = await reserveSponsor({ orgId: 'b', maxCostWei: op, ethUsdPrice8: PRICE });
    expect(c.ok).toBe(true);
    expect(await reserveSponsor({ orgId: 'c', maxCostWei: op, ethUsdPrice8: PRICE })).toEqual({
      ok: false,
      reason: 'daily_budget',
    });
    if (c.ok) await releaseSponsor(c.reservation);
    expect(await sponsoredToday()).toBe(600_000n);
  });
});

describe('prepare and submit a user operation (stub chain and bundler)', () => {
  const realEnabled = accountSettings.enabled;
  const sent: unknown[] = [];
  const bundler: Bundler = {
    estimate: async () => ({
      callGasLimit: 100_000n,
      verificationGasLimit: 400_000n,
      preVerificationGas: 50_000n,
    }),
    sponsor: async () => {
      throw new Error('no paymaster here');
    },
    send: async (op) => {
      sent.push(op);
      return `0x${'ab'.repeat(32)}`;
    },
    receipt: async () => null,
  };
  beforeEach(() => {
    accountSettings.enabled = () => true;
    setAccountsDeps({
      client: {
        readContract: async ({ functionName }: { functionName: string }) =>
          functionName === 'getAddress' ? SENDER : 0n,
        getCode: async () => undefined,
        estimateFeesPerGas: async () => ({ maxFeePerGas: 20_000_000n, maxPriorityFeePerGas: 1_000_000n }),
      } as never,
      bundler: () => bundler,
      chainId: 4663,
      ethUsdPrice8: async () => 3_000_00000000n,
    });
  });
  afterEach(() => {
    accountSettings.enabled = realEnabled;
    setAccountsDeps(undefined);
  });

  test('refused while accounts are off', async () => {
    accountSettings.enabled = () => false;
    const auth = softAuthenticator();
    await expect(
      prepareUserOp({ orgId: 'org_x', cred: credOf(auth), calls: [{ to: SENDER, value: 0n, data: '0x' }] }),
    ).rejects.toThrow('not switched on');
  });

  test('a new account carries its init code; the passkey signs the op hash; submit is single use', async () => {
    const auth = softAuthenticator();
    const p = await prepareUserOp({
      orgId: 'org_x',
      cred: credOf(auth),
      calls: [{ to: SENDER, value: 0n, data: '0x' }],
    });
    expect(p.userOp.factory).toBe(KERNEL_FACTORY);
    expect(p.sponsored).toBe(false);
    expect(p.challenge).toBe(hashChallenge(p.hash));
    await expect(
      submitUserOp({ orgId: 'org_other', prepId: p.id, assertion: auth.assert(p.challenge) }),
    ).rejects.toThrow('another organization');
    const again = await prepareUserOp({
      orgId: 'org_x',
      cred: credOf(auth),
      calls: [{ to: SENDER, value: 0n, data: '0x' }],
    });
    await expect(
      submitUserOp({
        orgId: 'org_x',
        prepId: again.id,
        assertion: auth.assert('d3JvbmctY2hhbGxlbmdlLWhlcmU'),
      }),
    ).rejects.toThrow('different operation');
    const third = await prepareUserOp({
      orgId: 'org_x',
      cred: credOf(auth),
      calls: [{ to: SENDER, value: 0n, data: '0x' }],
    });
    expect(
      await submitUserOp({ orgId: 'org_x', prepId: third.id, assertion: auth.assert(third.challenge) }),
    ).toMatch(/^0x(ab)+$/);
    expect(sent).toHaveLength(1);
    await expect(
      submitUserOp({ orgId: 'org_x', prepId: third.id, assertion: auth.assert(third.challenge) }),
    ).rejects.toThrow('expired');
  });
});
