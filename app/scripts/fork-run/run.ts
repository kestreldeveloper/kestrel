// biome-ignore-all lint/style/noNonNullAssertion: quote, step and signature indexes are fixed by the run itself
// biome-ignore-all lint/suspicious/noExplicitAny: wire objects are handled as JSON, as a client receives them
// Fork run: every transaction Kestrel sends or asks a user to sign, against a LOCAL anvil fork of Robinhood Chain
// (and of Arbitrum for the top-up source), with the real USDG, Relay depository, Permit2, Safe 1.4.1, Kernel and
// EntryPoint contracts. Started by contracts/script/fork-run.sh, which starts the forks, Postgres and Redis and stops
// them by pid. Nothing is sent anywhere but http://127.0.0.1 (Fork refuses any other URL and checks it is anvil).
//
//   FORK_URL=http://127.0.0.1:18700 ARB_FORK_URL=http://127.0.0.1:18701 DATABASE_URL=... REDIS_URL=... \
//     bun scripts/fork-run/run.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  type Address,
  encodeFunctionData,
  type Hex,
  keccak256,
  type LocalAccount,
  parseAbi,
  parseEventLogs,
  toHex,
  zeroHash,
} from 'viem';
import { entryPoint07Abi, toPackedUserOperation } from 'viem/account-abstraction';
import { kestrelCheckoutAbi, receiptAnchorAbi } from '../../src/shared/abi';
import {
  account,
  broadcastHashes,
  CONTRACTS,
  check,
  conclude,
  DEPOSITORY,
  erc20,
  Fork,
  finding,
  forgeScript,
  log,
  MULTICALL3,
  makeSafe,
  PERMIT2,
  ROLE,
  revertReason,
  roomInHour,
  safeExec,
  USDG,
  verdict,
} from './chain';

const FORK_URL = process.env.FORK_URL ?? 'http://127.0.0.1:18700';
const ARB_URL = process.env.ARB_FORK_URL ?? '';
const OUT_DIR = resolve(process.env.FORK_RUN_OUT ?? join(CONTRACTS, 'cache/fork-run'));
const RECORD = 'cache/deployments/fork-run.json';
const RECORD_PENDING = 'cache/deployments/fork-run-pending.json';
const ARB_USDC: Address = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const CARD = 50_000_000n;
/** FORK_RUN_PROVIDER=live: the order path uses the izipay adapter against the in-process izipay mock. */
const LIVE_PROVIDER = process.env.FORK_RUN_PROVIDER === 'live';

const fork = new Fork(FORK_URL, 4663, 'robinhood-fork');
const a = Object.fromEntries(Object.keys(ROLE).map((r) => [r, account(r as keyof typeof ROLE)])) as Record<
  keyof typeof ROLE,
  LocalAccount
>;
const owners = [a.owner1, a.owner2];
const meta: Record<string, unknown> = {};

const ownableAbi = parseAbi([
  'function acceptOwnership()',
  'function transferOwnership(address)',
  'function owner() view returns (address)',
  'function pendingOwner() view returns (address)',
]);

function artifact(name: string): { abi: any; bytecode: Hex } {
  const j = JSON.parse(readFileSync(join(CONTRACTS, `out/${name}.sol/${name}.json`), 'utf8'));
  return { abi: j.abi, bytecode: j.bytecode.object as Hex };
}

async function deploy(area: string, what: string, name: string, args: unknown[]): Promise<Address> {
  const { abi, bytecode } = artifact(name);
  const hash = await fork.wallet(a.deployer).deployContract({ abi, bytecode, args } as never);
  const r = await fork.pub.waitForTransactionReceipt({ hash });
  fork.record(area, what, r, r.status === 'success' ? 'deployed' : 'failed');
  if (!r.contractAddress) throw new Error(`${what}: no contract address`);
  return r.contractAddress;
}

/**
 * VerifyDeploy.s.sol as is against the fork (the same script and command as contracts/README.md Deploy step 4). Its block numbers
 * come from ArbSys on 4663 (ChainBlock.current()), the numbering eth_getLogs uses, so no wrapper is needed.
 */
async function verify(area: string, what: string, record: string, expected: string) {
  const v = verdict(
    forgeScript(fork, 'script/VerifyDeploy.s.sol', { KESTREL_DEPLOYMENT_FILE: record }, null),
  );
  check(area, what, expected, v);
  return v;
}

// ------------------------------------------------------------------ 1. accounts, Safes, deploy, verify

async function phaseDeploy() {
  await fork.assertLocalFork();
  const block = await fork.pub.getBlock();
  meta.forkBlock = block.number.toString();
  meta.forkBlockTime = new Date(Number(block.timestamp) * 1000).toISOString();
  meta.accounts = Object.fromEntries(
    Object.entries(a).map(([k, v]) => [k, `${v.address} (index ${ROLE[k as keyof typeof ROLE]})`]),
  );
  // anvil's mnemonic keys are public: on 4663 many of its accounts carry an EIP-7702 delegation to a sweeper. The run
  // wants plain EOAs (buyers, Safe owners), so that code is cleared on the fork and listed in the report.
  const delegated: string[] = [];
  for (const [k, v] of Object.entries(a)) {
    const code = await fork.pub.getCode({ address: v.address });
    if (code && code !== '0x') {
      delegated.push(`${k} ${v.address} (${code.slice(0, 8)}...)`);
      await fork.test.setCode({ address: v.address, bytecode: '0x' });
    }
  }
  meta.delegatedOnMainnet = delegated;
  await fork.fundEth(Object.values(a).map((x) => x.address));

  const area = 'setup';
  const ownerSafe = await makeSafe(
    fork,
    area,
    'owner Safe',
    [a.owner1, a.owner2, a.owner3],
    2,
    4663_01n,
    a.deployer,
  );
  const feeSafe = await makeSafe(fork, area, 'fee Safe', [a.fee1, a.fee2, a.fee3], 2, 4663_02n, a.deployer);
  meta.ownerSafe = ownerSafe;
  meta.feeSafe = feeSafe;

  const env = {
    KESTREL_OWNER_SAFE: ownerSafe,
    KESTREL_FEE_SAFE: feeSafe,
    KESTREL_USDG: USDG,
    KESTREL_RELAY_DEPOSITORY: DEPOSITORY,
    KESTREL_ANCHORER: a.anchorer.address,
    KESTREL_DEPLOYMENT_FILE: RECORD,
  };
  const dry = (what: string, over: Record<string, string>, expect: string) => {
    const r = forgeScript(fork, 'script/Deploy.s.sol', { ...env, ...over }, null);
    const v = verdict(r);
    check('deploy refusal', what, expect, v.startsWith(expect) ? expect : v);
  };
  dry('wrong depository (Multicall3)', { KESTREL_RELAY_DEPOSITORY: MULTICALL3 }, 'WrongAddress("depository"');
  dry('wrong USDG (Multicall3)', { KESTREL_USDG: MULTICALL3 }, 'WrongAddress("usdg"');
  dry('owner is an EOA, not a Safe', { KESTREL_OWNER_SAFE: a.owner1.address }, 'NoCodeAt("ownerSafe"');
  const oneOfOne = await makeSafe(
    fork,
    area,
    '1-of-1 Safe (for the threshold refusal)',
    [a.owner3],
    1,
    4663_03n,
    a.deployer,
  );
  dry('owner Safe with threshold 1', { KESTREL_OWNER_SAFE: oneOfOne }, 'NotASafe("ownerSafe"');

  await roomInHour(fork);
  const r = forgeScript(fork, 'script/Deploy.s.sol', env, {
    mnemonicIndex: ROLE.deployer,
    sender: a.deployer.address,
  });
  if (r.code !== 0) throw new Error(`Deploy.s.sol failed:\n${r.out.slice(-3000)}`);
  for (const h of broadcastHashes('Deploy.s.sol', 4663)) {
    const rc = await fork.pub.getTransactionReceipt({ hash: h });
    fork.record('deploy', 'Deploy.s.sol broadcast', rc, 'Deploy.s.sol post-deploy checks passed');
  }
  const rec = JSON.parse(readFileSync(join(CONTRACTS, RECORD), 'utf8'));
  meta.checkout = rec.checkout;
  meta.anchor = rec.anchor;
  const hashes = broadcastHashes('Deploy.s.sol', 4663);
  const created = (await fork.pub.getTransactionReceipt({ hash: hashes[0]! })).blockNumber;
  // the EVM's block.number on 4663 is the parent chain's (Multicall3.getBlockNumber reads it)
  const parent = await fork.pub.readContract({
    address: MULTICALL3,
    abi: parseAbi(['function getBlockNumber() view returns (uint256)']),
    functionName: 'getBlockNumber',
  });
  meta.recordBlockWritten = String(rec.block);
  meta.deployBlock = String(rec.block);
  meta.checkoutCreatedInBlock = created.toString();
  meta.parentBlockAtCheck = parent.toString();
  // F1 (fixed): the record carries the chain's own block (ArbSys.arbBlockNumber), at or before the creation receipt's
  // block and nowhere near the parent chain's number
  const own = BigInt(rec.block);
  check(
    'deploy',
    "record block is the chain's own block (eth_getLogs numbering): at or before creation, within 1000 blocks",
    'yes',
    own <= created && created - own <= 1000n && own > parent
      ? 'yes'
      : `no (record ${own}, created ${created}, parent ${parent})`,
  );
  await verify('deploy', 'VerifyDeploy.s.sol on the record Deploy.s.sol wrote', RECORD, 'VerifyDeploy: OK');
  // the old mistake is refused by name: the same record carrying the parent chain's block number
  const parentRecord = RECORD.replace(/\.json$/, '-parent-block.json');
  writeFileSync(join(CONTRACTS, parentRecord), JSON.stringify({ ...rec, block: Number(parent) }, null, 2));
  await verify(
    'deploy',
    "VerifyDeploy on the record with the parent chain's block.number as its block (the pre-fix record)",
    parentRecord,
    'VerifyFailed: record block is a parent-chain block number',
  );

  // a second deployment with the deployer as interim owner: VerifyDeploy passes PENDING, then the Safe accepts
  await roomInHour(fork);
  const k2 = await deploy(
    'deploy (pending)',
    'KestrelCheckout, interim owner = deployer',
    'KestrelCheckout',
    [a.deployer.address, PERMIT2, USDG, feeSafe, DEPOSITORY],
  );
  const k2Block = (await fork.pub.getBlockNumber({ cacheTime: 0 })).toString();
  const a2 = await deploy('deploy (pending)', 'ReceiptAnchor, interim owner = deployer', 'ReceiptAnchor', [
    a.deployer.address,
    a.anchorer.address,
  ]);
  for (const [c, n] of [
    [k2, 'checkout'],
    [a2, 'anchor'],
  ] as const)
    await fork.send('deploy (pending)', `${n}.transferOwnership(owner Safe)`, a.deployer, {
      to: c,
      data: encodeFunctionData({ abi: ownableAbi, functionName: 'transferOwnership', args: [ownerSafe] }),
    });
  const firstHour = await fork.pub.readContract({
    address: a2,
    abi: receiptAnchorAbi,
    functionName: 'FIRST_HOUR',
  });
  writeFileSync(
    join(CONTRACTS, RECORD_PENDING),
    JSON.stringify(
      {
        chainId: 4663,
        checkout: k2,
        anchor: a2,
        owner: ownerSafe,
        feeSafe,
        usdg: USDG,
        permit2: PERMIT2,
        depository: DEPOSITORY,
        anchorer: a.anchorer.address,
        firstHour: Number(firstHour),
        block: Number(k2Block),
        deployer: a.deployer.address,
      },
      null,
      2,
    ),
  );
  await verify(
    'deploy (pending)',
    'VerifyDeploy while ownership is pending',
    RECORD_PENDING,
    'VerifyDeploy: OK, ownership PENDING acceptance',
  );
  const accept = encodeFunctionData({ abi: ownableAbi, functionName: 'acceptOwnership' });
  await safeExec(
    fork,
    'deploy (pending)',
    'owner Safe: checkout.acceptOwnership (2 of 3)',
    ownerSafe,
    owners,
    k2,
    accept,
  );
  await verify(
    'deploy (pending)',
    'VerifyDeploy with checkout accepted, anchor still pending',
    RECORD_PENDING,
    'VerifyDeploy: OK, ownership PENDING acceptance',
  );
  await safeExec(
    fork,
    'deploy (pending)',
    'owner Safe: anchor.acceptOwnership (2 of 3)',
    ownerSafe,
    owners,
    a2,
    accept,
  );
  await verify(
    'deploy (pending)',
    'VerifyDeploy after the Safe accepted both',
    RECORD_PENDING,
    'VerifyDeploy: OK',
  );
  return { ownerSafe, feeSafe, checkout: rec.checkout as Address, anchor: rec.anchor as Address };
}

// ------------------------------------------------------------------ 2. owner setters through the Safe

async function phaseOwner(d: { ownerSafe: Address; feeSafe: Address; checkout: Address; anchor: Address }) {
  const area = 'owner';
  const k = (fn: string, args: unknown[] = []) =>
    encodeFunctionData({ abi: kestrelCheckoutAbi, functionName: fn as never, args: args as never });
  const an = (fn: string, args: unknown[] = []) =>
    encodeFunctionData({ abi: receiptAnchorAbi, functionName: fn as never, args: args as never });
  const exec = (what: string, to: Address, data: Hex, expect: 'success' | 'reverted' = 'success') =>
    safeExec(fork, area, what, d.ownerSafe, owners, to, data, expect);

  await exec('checkout.pause()', d.checkout, k('pause'));
  await verify(area, 'VerifyDeploy while paused', RECORD, 'VerifyFailed: paused');
  await exec('checkout.unpause()', d.checkout, k('unpause'));
  await verify(area, 'VerifyDeploy after unpause', RECORD, 'VerifyDeploy: OK');

  await exec(
    'checkout.setDepository(Multicall3, true): an extra depository',
    d.checkout,
    k('setDepository', [MULTICALL3, true]),
  );
  await verify(
    area,
    'VerifyDeploy with an extra depository allowlisted',
    RECORD,
    'VerifyFailed: extra depository allowlisted',
  );
  await exec(
    'checkout.setDepository(Multicall3, false)',
    d.checkout,
    k('setDepository', [MULTICALL3, false]),
  );
  await verify(area, 'VerifyDeploy after removing the extra depository', RECORD, 'VerifyDeploy: OK');

  await exec('anchor.setAnchorer(second anchorer)', d.anchor, an('setAnchorer', [a.anchorer2.address]));
  await verify(area, 'VerifyDeploy with another anchorer than recorded', RECORD, 'VerifyFailed: anchorer');
  await exec('anchor.setAnchorer(recorded anchorer)', d.anchor, an('setAnchorer', [a.anchorer.address]));
  await verify(area, 'VerifyDeploy after restoring the anchorer', RECORD, 'VerifyDeploy: OK');

  // rescue: USDG sent to the checkout by mistake goes to the fee Safe only
  await fork.fundToken(area, USDG, DEPOSITORY, d.checkout, 1_000_000n);
  const before = await fork.balanceOf(USDG, d.feeSafe);
  await exec('checkout.rescue(USDG, 1.00)', d.checkout, k('rescue', [USDG, 1_000_000n]));
  check(
    area,
    'rescue paid the fee Safe exactly',
    '1000000',
    String((await fork.balanceOf(USDG, d.feeSafe)) - before),
  );

  await exec('checkout.renounceOwnership() refused', d.checkout, k('renounceOwnership'), 'reverted');
  await exec('anchor.renounceOwnership() refused', d.anchor, an('renounceOwnership'), 'reverted');
  await fork.send(
    area,
    'checkout.pause() from a non-owner refused',
    a.stranger,
    { to: d.checkout, data: k('pause') },
    'reverted',
  );
  await safeExec(
    fork,
    area,
    'owner Safe with 1 of 3 signatures refused (GS020)',
    d.ownerSafe,
    [a.owner3],
    d.checkout,
    k('pause'),
    'reverted',
  );
  await verify(area, 'VerifyDeploy after the owner phase', RECORD, 'VerifyDeploy: OK');
}

// ------------------------------------------------------------------ 3. the app

type Sdk = {
  verifyCardTopup: (
    o: any,
    buyer: string,
    feeSafe: string,
    e: any,
  ) => { lines: { kind: string; amount: bigint }[] };
  verifyOrder: (
    o: any,
    buyer: string,
    feeSafe: string,
    e?: any,
  ) => { lines: { kind: string; amount: bigint }[] };
  verifyContractOrder: (
    o: any,
    buyer: string,
    feeSafe: string,
    checkout: string,
    call?: any,
    e?: any,
  ) => unknown;
  verifyTopup: (t: any, buyer: string, chainId: number, depositId?: string) => unknown;
  fillPermitSignature: (call: any, sig: Hex) => { to: Address; data: Hex; value: string };
};

async function phaseApp(d: { ownerSafe: Address; feeSafe: Address; checkout: Address; anchor: Address }) {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn',
    CHAIN_ID: '4663',
    RPC_URLS: FORK_URL,
    PUBLIC_RPC_URL: FORK_URL,
    CHECKOUT_ADDRESS: d.checkout,
    FEE_SAFE_ADDRESS: d.feeSafe,
    PROVIDER_MODE: 'mock',
    // FORK_RUN_PROVIDER=live: the order path runs through the real izipay adapter, answered in process by the
    // recorded-response mock (izipay-mock.ts). Throwaway values: the mock checks them, nothing leaves the process.
    ...(LIVE_PROVIDER
      ? {
          PROVIDER_MODE: 'live',
          PROVIDER_LIVE_WRITES: 'true',
          PROVIDER_BASE_URL: '',
          PROVIDER_API_KEY: 'izpk_test_fork_run_only',
          PROVIDER_API_SECRET: 'izps_fork_run_only',
          IZIPAY_DAILY_CARD_LIMIT: '100',
          // every card of the run comes from one address
          IZIPAY_DAILY_SHARE_NET_PCT: '100',
          // the run makes a minute's worth of izipay calls in seconds (eight cards plus two top-ups): room for them
          PROVIDER_RATE_PER_MIN: '240',
        }
      : {}),
    ACCOUNTS_ENABLED: 'true',
    WEBAUTHN_USE_PRECOMPILE: 'false',
    SPONSOR_ENABLED: 'false',
    ALERT_WEBHOOK_URL: '',
    TELEGRAM_BOT_TOKEN: '',
    BUNDLER_URL: '',
  });
  if (!/^postgres:\/\/[^@]*@?127\.0\.0\.1:\d+\//.test(process.env.DATABASE_URL ?? ''))
    throw new Error('DATABASE_URL must be the fork run Postgres on 127.0.0.1');
  if (!/^redis:\/\/127\.0\.0\.1:\d+/.test(process.env.REDIS_URL ?? ''))
    throw new Error('REDIS_URL must be the fork run Redis on 127.0.0.1');

  const { config } = await import('../../src/config');
  const { runMigrations } = await import('../../src/db/migrate');
  const { closeDb } = await import('../../src/db/client');
  const { closeRedis, getRedis } = await import('../../src/lib/redis');
  const { ethUsdPrice8 } = await import('../../src/modules/checkout/price');
  const { installRelayMock } = await import('./relay-mock');
  const { createCheckout } = await import('../../src/modules/checkout/service');
  const { createCardTopup } = await import('../../src/modules/checkout/card-topup');
  const { view } = await import('../../src/modules/checkout/routes');
  const { createTopup } = await import('../../src/modules/checkout/topup');
  const { contractFromWire, callsFromWire, decodeCheckoutBatch, DecodeRefused } = await import(
    '../../src/shared/decode'
  );
  const { advanceOrder, orderDeps } = await import('../../src/modules/orders/advance');
  const { getOrder, submitTx } = await import('../../src/modules/orders/repository');
  const { relayRefundDeps } = await import('../../src/modules/orders/relay-refund');
  const { pollTopup } = await import('../../src/modules/orders/topups');
  const { mockControl } = await import('../../src/modules/provider/mock');
  const { httpSettings } = await import('../../src/modules/provider/http');
  const { createIzipayMock } = await import('./izipay-mock');
  const izipay = createIzipayMock({ apiKey: 'izpk_test_fork_run_only', apiSecret: 'izps_fork_run_only' });
  if (LIVE_PROVIDER) {
    // every Provider call is answered in process; anything but izipay's own host is refused
    httpSettings.fetch = (url, init) => {
      if (!url.startsWith('https://izipay.me/api/v1/'))
        throw new Error(`fork run: unexpected Provider URL ${url}`);
      return izipay.fetch(url, init);
    };
  }
  /** The Provider invoice is paid and the card issued (mock Provider, or izipay's card.paid then card.issued). */
  const providerPaid = async (invoiceId: string) => {
    if (!LIVE_PROVIDER) return mockControl.markPaid(invoiceId);
    await izipay.control.pay(invoiceId);
    await izipay.control.issue(invoiceId);
  };
  const { hashOrder } = await import('../../src/modules/checkout/contract');
  const accounts = await import('../../src/modules/accounts/service');
  const { NotSponsoredError } = await import('../../src/modules/accounts/bundler');
  const { ENTRYPOINT } = await import('../../src/modules/accounts/kernel');
  const { setUsePrecompile, userOpHash } = await import('../../src/modules/accounts/userop');
  const { softAuthenticator } = await import('../../src/modules/accounts/testkit');
  const sdkPath = resolve(import.meta.dir, '../../../sdk/src/index.ts');
  const sdkReal = (await import(sdkPath)) as Sdk;
  const sdk = sdkReal;

  if (config.CHAIN_ID !== 4663 || config.RPC_URLS.join() !== FORK_URL)
    throw new Error('app config is not the fork');
  await runMigrations(config.DATABASE_URL);
  await getRedis().flushdb();
  meta.provider = LIVE_PROVIDER ? 'izipay adapter, answered by the izipay mock' : 'mock';
  const relay = installRelayMock(() => ethUsdPrice8(), USDG);
  relayRefundDeps.solvers = async () => [];
  orderDeps.alert = async () => false;
  const appConcluded: string[] = [];
  const say = (hashes: string[], s: string) => {
    conclude(hashes, s);
    appConcluded.push(s);
  };

  const buy = async (who: LocalAccount | Address, payWith: 'USDG' | 'ETH', email: string, amount = CARD) => {
    const buyer = (typeof who === 'string' ? who : who.address).toLowerCase() as Address;
    const o = await createCheckout({
      buyer,
      productId: LIVE_PROVIDER ? 'mastercard_online' : 'visa-us-virtual',
      amountMicros: amount,
      recipientEmail: email,
      payWith,
    });
    const wire = JSON.parse(JSON.stringify(view(o))) as any;
    const quote = relay.quotes[relay.quotes.length - 1]!;
    return { o, wire, buyer, depositId: quote.depositId };
  };
  const advance = async (orderId: string) => (await advanceOrder(orderId)) ?? 'locked';
  const refused = (fn: () => unknown): string => {
    try {
      fn();
      return 'accepted';
    } catch (e) {
      return e instanceof DecodeRefused || (e as Error).name === 'DecodeRefused'
        ? `refused: ${(e as Error).message}`
        : `error: ${(e as Error).message}`;
    }
  };
  const allowed = (buyer: string, depositId: string) => ({
    buyer,
    usdg: USDG,
    depositories: [DEPOSITORY],
    feeSafe: d.feeSafe,
    checkout: d.checkout,
    depositId,
  });
  const payAbi = parseAbi([
    'struct Order { bytes32 orderId; bytes32 relayRequestId; address payer; address depository; uint256 depositAmount; uint256 feeAmount; address feeSafe; uint256 deadline; }',
    'function payWithPermit(Order order, uint256 permitDeadline, uint8 v, bytes32 r, bytes32 s) returns (bytes32)',
  ]);

  // fund buyers with USDG from the depository (a real holder), on the fork only
  for (const r of [a.buyerPermit, a.buyerDirect, a.buyerPermit2, a.buyerRefund])
    await fork.fundToken('fund', USDG, DEPOSITORY, r.address, 200_000_000n);

  // -------- 3a. USDG, KestrelCheckout.payWithPermit (the wallet path without batching), full lifecycle
  {
    const area = 'buyer: USDG payWithPermit';
    const { o, wire, buyer, depositId } = await buy(a.buyerPermit, 'USDG', 'permit@example.com');
    sdk.verifyContractOrder(wire, buyer, d.feeSafe, d.checkout, wire.contract.call, {
      depositId,
      cardMicros: CARD,
      asset: 'USDG',
    });
    check(area, 'SDK verifyContractOrder on the template', 'ok', 'ok');
    const mode = contractFromWire({
      order: wire.contract.order,
      permitTypedData: wire.contract.permitTypedData,
    });
    const p = mode.permit;
    const sig = await a.buyerPermit.signTypedData({
      domain: { ...p.domain, verifyingContract: p.domain.verifyingContract as Address },
      types: { Permit: p.types.Permit!.map((f) => ({ ...f })) },
      primaryType: 'Permit',
      message: { ...p.message, owner: p.message.owner as Address, spender: p.message.spender as Address },
    });
    const filled = sdk.fillPermitSignature(wire.contract.call, sig);
    check(
      area,
      'SDK verifyContractOrder on the filled call',
      'accepted',
      refused(() =>
        sdk.verifyContractOrder(wire, buyer, d.feeSafe, d.checkout, filled, {
          depositId,
          cardMicros: CARD,
          asset: 'USDG',
        }),
      ),
    );
    const shown = decodeCheckoutBatch(
      callsFromWire([filled]),
      allowed(buyer, depositId),
      BigInt(wire.pay.amount),
      'USDG',
      mode,
    );
    check(area, 'site decode: total out = total shown', wire.pay.amount, String(shown.totalOut));
    const tx = { to: filled.to, data: filled.data, value: BigInt(filled.value) };
    // decode refusals on a tampered call (fee to another address) before any signing
    const [ord, dl, v, r, s] = (await import('viem')).decodeFunctionData({
      abi: payAbi,
      data: filled.data,
    }).args;
    const tampered = {
      ...filled,
      data: encodeFunctionData({
        abi: payAbi,
        functionName: 'payWithPermit',
        args: [{ ...ord, feeSafe: a.stranger.address }, dl, v, r, s],
      }),
    };
    check(
      area,
      'SDK refuses a call whose fee goes elsewhere',
      'refused',
      refused(() =>
        sdk.verifyContractOrder(wire, buyer, d.feeSafe, d.checkout, tampered, {
          depositId,
          cardMicros: CARD,
          asset: 'USDG',
        }),
      ).split(':')[0]!,
    );
    check(
      area,
      'SDK refuses another deposit id than the quote',
      'refused',
      refused(() =>
        sdk.verifyContractOrder(wire, buyer, d.feeSafe, d.checkout, filled, {
          depositId: zeroHash,
          cardMicros: CARD,
        }),
      ).split(':')[0]!,
    );
    check(
      area,
      'SDK refuses a card amount other than asked',
      'refused',
      refused(() =>
        sdk.verifyContractOrder(wire, buyer, d.feeSafe, d.checkout, filled, {
          depositId,
          cardMicros: CARD + 1n,
        }),
      ).split(':')[0]!,
    );

    const notPayer = await fork.send(
      area,
      'same call sent by another account (NotPayer)',
      a.stranger,
      tx,
      'reverted',
    );
    const paid = await fork.send(
      area,
      'payWithPermit (permit signed by the buyer, order built by the app)',
      a.buyerPermit,
      tx,
    );
    say([notPayer.hash], `contract refused: ${notPayer.reason}; app never saw it`);
    const replay = await fork.send(
      area,
      'the same order again (OrderAlreadyPaid)',
      a.buyerPermit,
      tx,
      'reverted',
    );
    await submitTx(o.orderId, paid.hash);
    const s1 = await advance(o.orderId);
    relay.status.set(o.relayRequestId.toLowerCase(), 'success');
    const s2 = await advance(o.orderId);
    const row = await getOrder(o.orderId);
    await providerPaid(row!.providerInvoiceId);
    let s3 = await advance(o.orderId);
    check(
      area,
      LIVE_PROVIDER
        ? 'worker: landed -> bridged -> paid -> issued (card at 0, waiting for its top-up)'
        : 'worker: landed -> bridged -> paid -> fulfilled',
      LIVE_PROVIDER ? 'landed,bridged,issued' : 'landed,bridged,fulfilled',
      [s1, s2, s3].join(),
    );
    if (LIVE_PROVIDER) {
      // the second payment: the card's face value onto the issued card, signed by the same buyer, no fee relaxation
      check(area, 'the card payment carried no Kestrel fee', '0', String(mode.order.feeAmount));
      const legArea = 'buyer: card top-up (second payment)';
      const leg = await createCardTopup({ parentOrderId: o.orderId, buyer, payWith: 'USDG' });
      const legWire = JSON.parse(JSON.stringify(view(leg))) as any;
      const legQuote = relay.quotes[relay.quotes.length - 1]!;
      const legLines = sdk.verifyCardTopup(legWire, buyer, d.feeSafe, {
        parentOrderId: o.orderId,
        cardMicros: CARD,
        cardPaymentFeeMicros: mode.order.feeAmount.toString(),
        depositId: legQuote.depositId,
        asset: 'USDG',
      }).lines;
      check(
        legArea,
        'SDK verifyCardTopup lines (default 1.5% ceiling)',
        'approve,deposit,fee',
        legLines.map((l: any) => l.kind).join(),
      );
      const feeLine = legLines.find((l: any) => l.kind === 'fee')!.amount as bigint;
      check(
        legArea,
        'top-up fee = 1.5% of the card',
        ((CARD * 150n + 9_999n) / 10_000n).toString(),
        feeLine.toString(),
      );
      check(
        legArea,
        'SDK refuses the top-up as a top-up of another card',
        'refused',
        refused(() =>
          sdk.verifyCardTopup(legWire, buyer, d.feeSafe, { parentOrderId: 'ord_other', cardMicros: CARD }),
        ).split(':')[0]!,
      );
      check(
        legArea,
        'SDK refuses a top-up fee above 1.5% once the card fee counts',
        'refused',
        refused(() =>
          sdk.verifyCardTopup(legWire, buyer, d.feeSafe, {
            parentOrderId: o.orderId,
            cardMicros: CARD,
            cardPaymentFeeMicros: '1',
          }),
        ).split(':')[0]!,
      );
      check(
        legArea,
        'a second open top-up is refused (the open one is offered again)',
        leg.orderId,
        (await createCardTopup({ parentOrderId: o.orderId, buyer, payWith: 'USDG' })).orderId,
      );
      check(
        legArea,
        'another wallet cannot build the top-up',
        'NOT_FOUND',
        await createCardTopup({
          parentOrderId: o.orderId,
          buyer: a.stranger.address.toLowerCase() as Address,
        })
          .then(() => 'built')
          .catch((e) => (e as { code?: string }).code ?? 'error'),
      );
      decodeCheckoutBatch(
        callsFromWire(legWire.calls),
        allowed(buyer, legQuote.depositId),
        BigInt(legWire.pay.amount),
        'USDG',
      );
      const names = [
        'approve(depository, deposit)',
        'depository.depositErc20 (top-up invoice)',
        'USDG fee transfer to the fee Safe',
      ];
      const legHashes: Hex[] = [];
      for (const [i, c] of (legWire.calls as { to: Address; data: Hex; value: string }[]).entries())
        legHashes.push(
          (
            await fork.send(legArea, names[i] ?? `call ${i}`, a.buyerPermit, {
              to: c.to,
              data: c.data,
              value: BigInt(c.value),
            })
          ).hash,
        );
      await submitTx(leg.orderId, legHashes.slice(1));
      const l1 = await advance(leg.orderId);
      relay.status.set(leg.relayRequestId.toLowerCase(), 'success');
      const l2 = await advance(leg.orderId);
      const l3 = await advance(leg.orderId);
      check(
        legArea,
        'top-up waits at bridged until izipay reports it paid',
        'landed,bridged,bridged',
        [l1, l2, l3].join(),
      );
      await izipay.control.payTopup(leg.invoiceId);
      const l4 = await advance(leg.orderId);
      check(legArea, 'izipay credited the card: the top-up is fulfilled', 'fulfilled', l4);
      s3 = (await getOrder(o.orderId))!.status;
      if (s3 !== 'fulfilled') s3 = await advance(o.orderId);
      check(area, 'the card order is fulfilled once its top-up is', 'fulfilled', s3);

      // a second top-up onto the same card, later, for an amount the payer names: its own payment with its own fee
      const moreArea = 'buyer: card top-up again (same card)';
      const MORE = 20_000_000n;
      const more = await createCardTopup({
        parentOrderId: o.orderId,
        buyer,
        payWith: 'USDG',
        amountMicros: MORE,
      });
      const moreWire = JSON.parse(JSON.stringify(view(more))) as any;
      const moreQuote = relay.quotes[relay.quotes.length - 1]!;
      check(moreArea, 'a new top-up order on the same card order', o.orderId, moreWire.parentOrderId);
      check(
        moreArea,
        'the amount the payer named goes on the card',
        MORE.toString(),
        moreWire.fees.cardMicros,
      );
      const moreLines = sdk.verifyCardTopup(moreWire, buyer, d.feeSafe, {
        parentOrderId: o.orderId,
        cardMicros: MORE,
        depositId: moreQuote.depositId,
        asset: 'USDG',
      }).lines;
      check(
        moreArea,
        'SDK verifyCardTopup lines (default 1.5% ceiling)',
        'approve,deposit,fee',
        moreLines.map((l: any) => l.kind).join(),
      );
      const moreFee = moreLines.find((l: any) => l.kind === 'fee')!.amount as bigint;
      check(
        moreArea,
        'top-up fee = 1.5% of this top-up',
        ((MORE * 150n + 9_999n) / 10_000n).toString(),
        moreFee.toString(),
      );
      check(
        moreArea,
        'SDK refuses it as a top-up of another amount',
        'refused',
        refused(() =>
          sdk.verifyCardTopup(moreWire, buyer, d.feeSafe, { parentOrderId: o.orderId, cardMicros: CARD }),
        ).split(':')[0]!,
      );
      decodeCheckoutBatch(
        callsFromWire(moreWire.calls),
        allowed(buyer, moreQuote.depositId),
        BigInt(moreWire.pay.amount),
        'USDG',
      );
      const moreHashes: Hex[] = [];
      for (const [i, c] of (moreWire.calls as { to: Address; data: Hex; value: string }[]).entries())
        moreHashes.push(
          (
            await fork.send(moreArea, names[i] ?? `call ${i}`, a.buyerPermit, {
              to: c.to,
              data: c.data,
              value: BigInt(c.value),
            })
          ).hash,
        );
      await submitTx(more.orderId, moreHashes.slice(1));
      const m1 = await advance(more.orderId);
      relay.status.set(more.relayRequestId.toLowerCase(), 'success');
      const m2 = await advance(more.orderId);
      await izipay.control.payTopup(more.invoiceId);
      const m3 = await advance(more.orderId);
      check(
        moreArea,
        'landed, bridged, then izipay credited the card: fulfilled',
        'landed,bridged,fulfilled',
        [m1, m2, m3].join(),
      );
      check(
        moreArea,
        'the card order stays fulfilled',
        'fulfilled',
        String((await getOrder(o.orderId))!.status),
      );
      meta.cardTopupAgain = {
        topupOrder: more.orderId,
        amountMicros: MORE.toString(),
        total: moreWire.pay.amount,
        feeMicros: moreFee.toString(),
        providerFeeMicros: moreWire.fees.providerFeeMicros,
        relayFeeMicros: moreWire.fees.relayFeeMicros,
        status: m3,
      };
      say(
        moreHashes,
        `card top-up again: ${MORE / 1_000_000n} USD onto the same card, SDK verifyCardTopup, sent one by one, landed, bridged, izipay topup.completed, top-up ${m3}; card order fulfilled`,
      );
      const legRow = await getOrder(leg.orderId);
      meta.cardTopup = {
        cardOrder: o.orderId,
        topupOrder: leg.orderId,
        cardPayment: {
          depositMicros: mode.order.depositAmount.toString(),
          feeMicros: mode.order.feeAmount.toString(),
        },
        topupPayment: {
          total: legWire.pay.amount,
          feeMicros: feeLine.toString(),
          providerFeeMicros: legWire.fees.providerFeeMicros,
          relayFeeMicros: legWire.fees.relayFeeMicros,
        },
        topupStatus: legRow?.status,
      };
      say(
        legHashes,
        `card top-up: built after issue, SDK verifyCardTopup at the default 1.5%, sent one by one, landed, bridged, izipay topup.completed, top-up ${l4}; card order ${s3}`,
      );
    }
    say(
      [paid.hash],
      `landed (contract path), then bridged (Relay status mocked: success), paid and fulfilled (${LIVE_PROVIDER ? 'izipay adapter on the izipay mock' : 'Provider mock'}); final ${s3}`,
    );
    say([replay.hash], `contract refused: ${replay.reason}; order stays ${s3}`);
    meta.permitOrder = { orderId: o.orderId, order: mode.order };

    // contract refusals on orders with fresh ids, from the buyer (checks run before any token moves)
    const base = mode.order;
    const fresh = (over: Partial<typeof base>) => ({
      ...base,
      orderId: keccak256(toHex(`fork-run-${Math.random()}`)),
      relayRequestId: keccak256(toHex(`fork-run-rid-${Math.random()}`)),
      ...over,
    });
    const sendOrder = async (what: string, o2: typeof base) => {
      const res = await fork.send(
        area,
        what,
        a.buyerPermit,
        {
          to: d.checkout,
          data: encodeFunctionData({
            abi: payAbi,
            functionName: 'payWithPermit',
            args: [
              {
                ...o2,
                payer: o2.payer as Address,
                depository: o2.depository as Address,
                feeSafe: o2.feeSafe as Address,
              },
              dl,
              v,
              r,
              s,
            ],
          }),
        },
        'reverted',
      );
      conclude([res.hash], `contract refused: ${res.reason}`);
    };
    await sendOrder('order with another fee Safe (WrongFeeSafe)', fresh({ feeSafe: a.stranger.address }));
    await sendOrder(
      'order with a depository not allowed (DepositoryNotAllowed)',
      fresh({ depository: MULTICALL3 }),
    );
    await sendOrder('order past its deadline (DeadlinePassed)', fresh({ deadline: 1n }));
    await sendOrder('order with a zero deposit (ZeroAmount)', fresh({ depositAmount: 0n }));
    await sendOrder(
      'new order id, reused Relay request id (RelayIdAlreadyUsed)',
      fresh({ relayRequestId: base.relayRequestId }),
    );
    await safeExec(
      fork,
      area,
      'owner Safe: checkout.pause()',
      d.ownerSafe,
      owners,
      d.checkout,
      encodeFunctionData({ abi: kestrelCheckoutAbi, functionName: 'pause' }),
    );
    await sendOrder('valid new order while paused (EnforcedPause)', fresh({}));
    await safeExec(
      fork,
      area,
      'owner Safe: checkout.unpause()',
      d.ownerSafe,
      owners,
      d.checkout,
      encodeFunctionData({ abi: kestrelCheckoutAbi, functionName: 'unpause' }),
    );
  }

  // -------- 3b. USDG legacy calls, sent one by one (approve, deposit, fee)
  {
    const area = 'buyer: USDG calls one by one';
    const { o, wire, buyer, depositId } = await buy(a.buyerDirect, 'USDG', 'direct@example.com');
    const lines = sdk.verifyOrder(wire, buyer, d.feeSafe, {
      depositId,
      cardMicros: CARD,
      asset: 'USDG',
    }).lines;
    check(
      area,
      'SDK verifyOrder lines',
      LIVE_PROVIDER ? 'approve,deposit' : 'approve,deposit,fee',
      lines.map((l) => l.kind).join(),
    );
    decodeCheckoutBatch(
      callsFromWire(wire.calls),
      allowed(buyer, depositId),
      BigInt(wire.pay.amount),
      'USDG',
    );
    const names = [
      'approve(depository, deposit)',
      'depository.depositErc20',
      'USDG fee transfer to the fee Safe',
    ];
    const hashes: Hex[] = [];
    for (const [i, c] of (wire.calls as { to: Address; data: Hex; value: string }[]).entries())
      hashes.push(
        (
          await fork.send(area, names[i] ?? `call ${i}`, a.buyerDirect, {
            to: c.to,
            data: c.data,
            value: BigInt(c.value),
          })
        ).hash,
      );
    await submitTx(o.orderId, hashes.slice(1));
    const st = await advance(o.orderId);
    check(area, 'worker on the deposit and fee hashes', 'landed', st);
    say(hashes, `landed (one-by-one batch rule on the deposit and fee transactions); ${st}`);
  }

  // -------- 3c. ETH: native deposit plus a plain ETH fee
  {
    const area = 'buyer: ETH';
    const price = await ethUsdPrice8();
    meta.ethUsdPrice8 = price.toString();
    const { o, wire, buyer, depositId } = await buy(a.buyerEth, 'ETH', 'eth@example.com');
    const lines = sdk.verifyOrder(wire, buyer, d.feeSafe, {
      depositId,
      cardMicros: CARD,
      asset: 'ETH',
    }).lines;
    check(
      area,
      'SDK verifyOrder lines',
      LIVE_PROVIDER ? 'deposit' : 'deposit,fee',
      lines.map((l) => l.kind).join(),
    );
    check(
      area,
      'SDK refuses the ETH order as USDG',
      'refused',
      refused(() => sdk.verifyOrder(wire, buyer, d.feeSafe, { depositId, asset: 'USDG' })).split(':')[0]!,
    );
    const hashes: Hex[] = [];
    for (const c of wire.calls as { to: Address; data: Hex; value: string }[])
      hashes.push(
        (
          await fork.send(
            area,
            c.data === '0x' ? 'ETH fee to the fee Safe' : 'depository.depositNative',
            a.buyerEth,
            { to: c.to, data: c.data, value: BigInt(c.value) },
          )
        ).hash,
      );
    await submitTx(o.orderId, hashes);
    const st = await advance(o.orderId);
    check(area, 'worker on the deposit and fee hashes', 'landed', st);
    say(hashes, `landed (native rule: both from the buyer, deposit and fee matched); ${st}`);
  }

  // -------- 3d. Permit2 pay() with the order as witness (contract function; the app builds payWithPermit only)
  {
    const area = 'buyer: Permit2 pay()';
    const { o, wire, buyer, depositId } = await buy(a.buyerPermit2, 'USDG', 'permit2@example.com');
    sdk.verifyContractOrder(wire, buyer, d.feeSafe, d.checkout, wire.contract.call, {
      depositId,
      cardMicros: CARD,
      asset: 'USDG',
    });
    const mode = contractFromWire({
      order: wire.contract.order,
      permitTypedData: wire.contract.permitTypedData,
    });
    const ord = {
      ...mode.order,
      payer: mode.order.payer as Address,
      depository: mode.order.depository as Address,
      feeSafe: mode.order.feeSafe as Address,
    };
    const total = ord.depositAmount + ord.feeAmount;
    const ap = await fork.send(area, 'USDG.approve(Permit2, max)', a.buyerPermit2, {
      to: USDG,
      data: encodeFunctionData({ abi: erc20, functionName: 'approve', args: [PERMIT2, 2n ** 256n - 1n] }),
    });
    const nonce = BigInt(keccak256(toHex(o.orderId))) >> 8n;
    const deadline = ord.deadline;
    const sig = await a.buyerPermit2.signTypedData({
      domain: { name: 'Permit2', chainId: 4663, verifyingContract: PERMIT2 },
      types: {
        PermitWitnessTransferFrom: [
          { name: 'permitted', type: 'TokenPermissions' },
          { name: 'spender', type: 'address' },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
          { name: 'witness', type: 'Order' },
        ],
        TokenPermissions: [
          { name: 'token', type: 'address' },
          { name: 'amount', type: 'uint256' },
        ],
        Order: [
          { name: 'orderId', type: 'bytes32' },
          { name: 'relayRequestId', type: 'bytes32' },
          { name: 'payer', type: 'address' },
          { name: 'depository', type: 'address' },
          { name: 'depositAmount', type: 'uint256' },
          { name: 'feeAmount', type: 'uint256' },
          { name: 'feeSafe', type: 'address' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
      primaryType: 'PermitWitnessTransferFrom',
      message: {
        permitted: { token: USDG, amount: total },
        spender: d.checkout,
        nonce,
        deadline,
        witness: ord,
      },
    });
    const data = encodeFunctionData({
      abi: kestrelCheckoutAbi,
      functionName: 'pay',
      args: [ord, { permitted: { token: USDG, amount: total }, nonce, deadline }, sig],
    });
    const wrong = encodeFunctionData({
      abi: kestrelCheckoutAbi,
      functionName: 'pay',
      args: [ord, { permitted: { token: USDG, amount: total - 1n }, nonce, deadline }, sig],
    });
    const w = await fork.send(
      area,
      'pay() with a permit for less than deposit + fee (WrongPermitAmount)',
      a.buyerPermit2,
      { to: d.checkout, data: wrong },
      'reverted',
    );
    conclude([w.hash], `contract refused: ${w.reason}`);
    const paid = await fork.send(area, 'pay() (Permit2 witness = the order)', a.buyerPermit2, {
      to: d.checkout,
      data,
    });
    await submitTx(o.orderId, paid.hash);
    const st = await advance(o.orderId);
    check(area, 'worker on the pay() receipt', 'landed', st);
    check(
      area,
      'app hashOrder = contract hashOrder',
      hashOrder(mode.order),
      await fork.pub.readContract({
        address: d.checkout,
        abi: kestrelCheckoutAbi,
        functionName: 'hashOrder',
        args: [ord],
      }),
    );
    say([paid.hash], `landed (contract rule: the same CheckoutReceipt as payWithPermit); ${st}`);
    conclude([ap.hash], 'setup for pay(): the app never asks for this approval');
  }

  // -------- 3e. atomic batch from a passkey smart account (Kernel v3.1 + WebAuthn validator, EntryPoint 0.7)
  {
    const area = 'buyer: passkey account batch';
    setUsePrecompile(false);
    const auth = softAuthenticator();
    const cred = { credentialId: auth.credentialId, pubX: auth.pubX, pubY: auth.pubY, rpId: 'localhost' };
    let lastTx: Hex | null = null;
    accounts.setAccountsDeps({
      client: fork.pub as never,
      chainId: 4663,
      bundler: () => ({
        estimate: async () => ({
          callGasLimit: 800_000n,
          verificationGasLimit: 4_000_000n,
          preVerificationGas: 120_000n,
        }),
        sponsor: async () => {
          throw new NotSponsoredError();
        },
        send: async (op) => {
          const packed = toPackedUserOperation(op as never);
          const res = await fork.send(
            area,
            'EntryPoint.handleOps (in-process bundler, account pays its gas)',
            a.bundler,
            {
              to: ENTRYPOINT,
              data: encodeFunctionData({
                abi: entryPoint07Abi,
                functionName: 'handleOps',
                args: [[packed], a.bundler.address],
              }),
              gas: 8_000_000n,
            },
          );
          lastTx = res.hash;
          const ev = parseEventLogs({
            abi: entryPoint07Abi,
            eventName: 'UserOperationEvent',
            logs: res.receipt.logs,
          });
          check(area, 'UserOperationEvent.success', 'true', String(ev[0]?.args.success));
          return userOpHash(op, 4663);
        },
        receipt: async () => null,
      }),
    });
    const accountAddr = await accounts.accountAddressOf(cred);
    meta.passkeyAccount = accountAddr;
    await fork.fundEth([accountAddr], 10n ** 18n);
    await fork.fundToken('fund', USDG, DEPOSITORY, accountAddr, 200_000_000n);
    const { o, wire, buyer, depositId } = await buy(accountAddr, 'USDG', 'passkey@example.com');
    sdk.verifyOrder(wire, buyer, d.feeSafe, { depositId, cardMicros: CARD, asset: 'USDG' });
    const calls = callsFromWire(wire.calls).map((c) => ({
      to: c.to as Address,
      data: c.data as Hex,
      value: c.value,
    }));
    const prep = await accounts.prepareUserOp({ orgId: 'fork-run-org', cred, calls });
    const assertion = auth.assert(prep.challenge);
    const opHash = await accounts.submitUserOp({ orgId: 'fork-run-org', prepId: prep.id, assertion });
    if (!lastTx) throw new Error('bundler did not send');
    await submitTx(o.orderId, lastTx, { userOpHash: opHash });
    const st = await advance(o.orderId);
    check(area, 'worker on the handleOps receipt', 'landed', st);
    say(
      [lastTx],
      `landed (batch rule: deposit and fee from the account in one transaction; deploys the account); ${st}`,
    );
  }

  // -------- 3f. top-up from Arbitrum USDC (signed on the source chain; the fill on 4663 is simulated)
  if (ARB_URL) {
    const area = 'buyer: top-up from Arbitrum';
    const arb = new Fork(ARB_URL, 42161, 'arbitrum-fork');
    await arb.assertLocalFork();
    meta.arbForkBlock = (await arb.pub.getBlockNumber({ cacheTime: 0 })).toString();
    await arb.fundEth([a.buyerTopup.address]);
    await arb.fundToken(area, ARB_USDC, DEPOSITORY, a.buyerTopup.address, 200_000_000n);
    const t = await createTopup({
      buyer: a.buyerTopup.address.toLowerCase() as Address,
      originChainId: 42161,
      usdgMicros: CARD,
    });
    const wire = JSON.parse(JSON.stringify(t));
    const depositId = relay.quotes[relay.quotes.length - 1]!.depositId;
    sdk.verifyTopup(wire, a.buyerTopup.address, 42161, depositId);
    check(
      area,
      'SDK refuses the top-up on a wallet on Base',
      'refused',
      refused(() => sdk.verifyTopup(wire, a.buyerTopup.address, 8453, depositId)).split(':')[0]!,
    );
    const hashes: Hex[] = [];
    for (const [i, c] of (wire.calls as { to: Address; data: Hex; value: string }[]).entries())
      hashes.push(
        (
          await arb.send(
            area,
            i === 0 ? 'USDC.approve(depository)' : 'depository.depositErc20 (USDC)',
            a.buyerTopup,
            { to: c.to, data: c.data, value: BigInt(c.value) },
          )
        ).hash,
      );
    const p1 = await pollTopup(t);
    relay.status.set(t.relayRequestId.toLowerCase(), 'success');
    const p2 = await pollTopup(t);
    check(area, 'top-up status (Relay status mocked)', 'pending,success', `${p1.state},${p2.state}`);
    say(hashes, `top-up tracked: ${p1.state} then ${p2.state} (status from the mocked Relay API)`);
    const fill = await fork.fundToken(area, USDG, DEPOSITORY, a.buyerTopup.address, BigInt(t.usdgMicros));
    conclude([fill], 'simulated Relay fill on 4663 (impersonated depository): not a Kestrel transaction');
  } else meta.topup = 'skipped: no ARB_FORK_URL';

  // -------- 3g. Relay refund evidence: a refunded order is matched from chain facts only
  {
    const area = 'refund evidence';
    const pay = async (email: string, amount: bigint) => {
      const { o, wire } = await buy(a.buyerRefund, 'USDG', email, amount);
      const mode = contractFromWire({
        order: wire.contract.order,
        permitTypedData: wire.contract.permitTypedData,
      });
      const p = mode.permit;
      const sig = await a.buyerRefund.signTypedData({
        domain: { ...p.domain, verifyingContract: p.domain.verifyingContract as Address },
        types: { Permit: p.types.Permit!.map((f) => ({ ...f })) },
        primaryType: 'Permit',
        message: { ...p.message, owner: p.message.owner as Address, spender: p.message.spender as Address },
      });
      const filled = sdk.fillPermitSignature(wire.contract.call, sig);
      const res = await fork.send(area, `payWithPermit (${email})`, a.buyerRefund, {
        to: filled.to,
        data: filled.data,
      });
      await submitTx(o.orderId, res.hash);
      check(area, `worker lands ${email}`, 'landed', await advance(o.orderId));
      return { o, hash: res.hash, depositAmount: mode.order.depositAmount, feeAmount: mode.order.feeAmount };
    };
    const good = await pay('refund@example.com', CARD);
    const refundTx = await fork.fundToken(area, USDG, DEPOSITORY, a.buyerRefund.address, good.depositAmount);
    relay.status.set(good.o.relayRequestId.toLowerCase(), 'refund');
    relay.detail.set(good.o.relayRequestId.toLowerCase(), {
      inTxHashes: [good.hash],
      txHashes: [good.hash, refundTx],
    });
    const st = await advance(good.o.orderId);
    check(area, 'exact refund from the depository is recorded', 'refunded', st);
    conclude(
      [refundTx],
      `refund evidence: matched (depository -> buyer, exact deposit, linked to the deposit tx); order ${st}`,
    );

    const short = await pay('refund-short@example.com', 20_000_000n);
    const shortTx = await fork.fundToken(
      area,
      USDG,
      DEPOSITORY,
      a.buyerRefund.address,
      short.depositAmount - 1n,
    );
    relay.status.set(short.o.relayRequestId.toLowerCase(), 'refund');
    relay.detail.set(short.o.relayRequestId.toLowerCase(), { inTxHashes: [short.hash], txHashes: [shortTx] });
    const st2 = await advance(short.o.orderId);
    check(area, 'a refund one unit short goes to review', 'review', st2);
    conclude([shortTx], `refund evidence: not matched (no_exact_transfer); order ${st2} for the owner`);

    // a Relay failure goes to review; the owner refunds from the fee Safe and records it with the owner script
    const failed = await pay('refund-owner@example.com', 20_000_000n);
    relay.status.set(failed.o.relayRequestId.toLowerCase(), 'failure');
    check(area, 'a Relay failure goes to review', 'review', await advance(failed.o.orderId));
    await fork.fundToken(area, USDG, DEPOSITORY, d.feeSafe, 100_000_000n);
    const { recordOwnerRefund } = await import('../../src/modules/orders/repository');
    const amount = failed.depositAmount + failed.feeAmount;
    const ownerTx = await safeExec(
      fork,
      area,
      'fee Safe: USDG.transfer(buyer, deposit + fee) (owner refund, 2 of 3)',
      d.feeSafe,
      [a.fee1, a.fee2],
      USDG,
      encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [a.buyerRefund.address, amount] }),
    );
    const record = async (txHash: string, amt: bigint) => {
      try {
        return (
          await recordOwnerRefund(failed.o.orderId, {
            txHash,
            amount: amt,
            reason: 'fork run: Relay failure',
          })
        ).status;
      } catch (e) {
        return `refused: ${(e as Error).message}`;
      }
    };
    // the refund transaction is read on chain before it is recorded
    const refusedAs = (v: string, why: string) =>
      v.startsWith('refused:') && v.includes(why) ? 'refused' : v;
    check(
      area,
      "owner refund refused: the order's own payment transaction given as the refund",
      'refused',
      refusedAs(await record(failed.hash, amount), 'payment on record'),
    );
    // a two-step card payment has no fee, so its deposit is the whole amount: nothing to tell apart there
    if (failed.feeAmount > 0n)
      check(
        area,
        'owner refund refused: the fee Safe transfer recorded as the deposit only (amount differs)',
        'refused',
        refusedAs(await record(ownerTx.hash, failed.depositAmount), 'no USDG transfer of exactly'),
      );
    const ownerRow = await record(ownerTx.hash, amount);
    check(area, 'owner refund (deposit + fee) recorded', 'refunded', ownerRow);
    conclude([ownerTx.hash], `owner refund: recordOwnerRefund -> ${ownerRow}`);
  }

  meta.relayQuotesMocked = relay.quotes.length;
  if (LIVE_PROVIDER) {
    const st = izipay.control.state();
    meta.izipay = {
      cards: st.cards.length,
      issued: st.cards.filter((c) => c.issue_status === 'issued').length,
      requests: st.requests.length,
      topups: st.topups.length,
      topupsCompleted: st.topups.filter((t) => t.status === 'completed').length,
    };
    check(
      'provider: izipay (live adapter)',
      'the face value and a second top-up went on the card through two top-up invoices',
      '2',
      String(st.topups.filter((t) => t.status === 'completed').length),
    );
    check(
      'provider: izipay (live adapter)',
      'every Provider call carried a valid izipay signature (mock 401s)',
      '0',
      String(st.unauthorized),
    );
  }
  // -------- 3h. a bulk order through the HTTP API and the real worker (FORK_RUN_BULK=1, see bulk.ts)
  if (LIVE_PROVIDER && process.env.FORK_RUN_BULK === '1') {
    const { bulkFlow } = await import('./bulk');
    meta.bulk = await bulkFlow({
      fork,
      relay,
      buyer: a.buyerBulk,
      other: a.stranger,
      feeSafe: d.feeSafe,
      sdk,
    });
  }
  relay.restore();
  accounts.setAccountsDeps(undefined);
  await closeRedis();
  await closeDb();
  return appConcluded;
}

// ------------------------------------------------------------------ 4. receipt anchoring by the real job (moves time: runs last)

async function phaseAnchor(d: { ownerSafe: Address; checkout: Address; anchor: Address }) {
  const area = 'anchor';
  const read = <T>(functionName: string, args: unknown[] = []) =>
    fork.pub.readContract({
      address: d.anchor,
      abi: receiptAnchorAbi,
      functionName: functionName as never,
      args: args as never,
    }) as Promise<T>;
  const call = (fn: string, args: unknown[]) =>
    encodeFunctionData({ abi: receiptAnchorAbi, functionName: fn as never, args: args as never });
  const first = await read<bigint>('FIRST_HOUR');
  const F = Number(first);

  // the real job (app/src/modules/receipts/anchor.ts) against the app database of phase 3, the chain clock as its clock
  const { getDb, closeDb } = await import('../../src/db/client');
  const { closeRedis } = await import('../../src/lib/redis');
  const { orders } = await import('../../src/db/schema');
  const { runAnchorJob } = await import('../../src/modules/receipts/anchor');
  const { getHour, leavesOf } = await import('../../src/modules/receipts/store');
  const { receiptProof } = await import('../../src/modules/receipts/routes');
  const { verifyReceipt } = await import('../../src/modules/receipts/leaf');
  const { isNotNull } = await import('drizzle-orm');
  let chainNow = Number((await fork.pub.getBlock()).timestamp);
  const alerts: string[] = [];
  const job = async (what: string, account: LocalAccount | null = a.anchorer) => {
    chainNow = Number((await fork.pub.getBlock()).timestamp);
    const r = await runAnchorJob({
      client: fork.pub as never,
      account,
      anchor: d.anchor,
      chainId: 4663,
      now: () => chainNow * 1000,
      alert: async (key) => {
        alerts.push(key);
      },
      settings: {
        lagSec: 60,
        maxHoursPerRun: 24,
        alertLagSec: 7200,
        stuckSec: 300,
        receiptTimeoutMs: 30_000,
        verifyPerRun: 50,
        unconfirmedHours: 6,
      },
    });
    for (const m of r.mined)
      if (m.txHash)
        fork.record(
          area,
          `anchor job: anchor(hour ${m.hour - F === 0 ? 'first' : `first+${m.hour - F}`}) (${what})`,
          await fork.pub.getTransactionReceipt({ hash: m.txHash }),
          `mined; root ${m.root}`,
        );
    return r;
  };
  const advanceTo = async (t: number) => {
    const ts = Number((await fork.pub.getBlock()).timestamp);
    if (t > ts) await fork.test.increaseTime({ seconds: t - ts });
    await fork.test.mine({ blocks: 1 });
  };
  // the safe block trails the head; mine past it so the job can count hours anchored
  const settle = () => fork.test.mine({ blocks: 80 });

  const landed = (await getDb().select({ id: orders.id }).from(orders).where(isNotNull(orders.landedAt))).map(
    (o) => o.id,
  );
  meta.anchorLandedOrders = landed.length;

  if (Math.floor(chainNow / 3600) === F) {
    const before = await job('first hour not over');
    check(
      area,
      'job before the first hour ends: nothing sent',
      'ok;0',
      `${before.state};${before.mined.length}`,
    );
    const r = await fork.send(
      area,
      'anchor(current hour) before it is over (HourNotOver)',
      a.anchorer,
      { to: d.anchor, data: call('anchor', [first, zeroHash]) },
      'reverted',
    );
    conclude([r.hash], `contract refused: ${r.reason}`);
  }
  await advanceTo((F + 2) * 3600 + 120);
  for (const [what, from, hour] of [
    ['anchor by a stranger (NotAnchorer)', a.stranger, first],
    ['anchor of a later hour first (OutOfOrder)', a.anchorer, first + 1n],
  ] as const) {
    const r = await fork.send(
      area,
      what,
      from,
      { to: d.anchor, data: call('anchor', [hour, zeroHash]) },
      'reverted',
    );
    conclude([r.hash], `contract refused: ${r.reason}`);
  }

  const run1 = await job('two finished hours');
  check(
    area,
    'job: anchors first and first+1, one tx each',
    `${F},${F + 1}`,
    run1.mined.map((m) => m.hour).join(),
  );
  check(area, 'nextHour after the job', String(F + 2), String(await read<bigint>('nextHour')));
  const again = await job('re-run, nothing due');
  check(area, 're-run sends nothing (reads the chain first)', '0', String(again.mined.length));
  await settle();
  const run2 = await job('safe block reached');
  check(area, 'hours marked anchored once the safe block holds them', `${F},${F + 1}`, run2.confirmed.join());
  const h0 = await getHour(F);
  const h1 = await getHour(F + 1);
  check(area, 'rootOf(first) = the sealed root', String(h0?.root), await read<Hex>('rootOf', [first]));
  check(area, 'rootOf(first+1) = the sealed root', String(h1?.root), await read<Hex>('rootOf', [first + 1n]));
  const sealedIds = [...(await leavesOf(F)), ...(await leavesOf(F + 1))].map((l) => l.orderId).sort();
  check(
    area,
    'every landed order of the run is a leaf (none left out)',
    [...landed].sort().join(),
    sealedIds.join(),
  );
  meta.anchorRoots = {
    first: h0?.root,
    firstLeaves: h0?.leafCount,
    next: h1?.root,
    nextLeaves: h1?.leafCount,
  };
  const sample = landed[0];
  if (sample) {
    const p = await receiptProof(sample);
    const ok =
      p !== null &&
      p.hour !== null &&
      verifyReceipt(p.receipt, p.proof, await read<Hex>('rootOf', [BigInt(p.hour)]));
    check(area, 'GET /v1/receipts/{orderId}/proof verifies against rootOf on chain', 'true', String(ok));
  } else finding('anchor: no landed order in the run, so no receipt proof was checked against the chain');

  // owner Safe anchors an empty hour itself (the job never sealed it: nothing landed then)
  await advanceTo((F + 3) * 3600 + 120);
  const own = await safeExec(
    fork,
    area,
    'owner Safe: anchor(first+2, empty root)',
    d.ownerSafe,
    owners,
    d.anchor,
    call('anchor', [first + 2n, zeroHash]),
  );
  conclude([own.hash], 'anchored by the owner');
  const root = (h0?.root ?? zeroHash) as Hex;
  const newRoot = keccak256(toHex(`fork-run correction ${root}`));
  await safeExec(
    fork,
    area,
    'owner Safe: supersede(first hour, new root, reason)',
    d.ownerSafe,
    owners,
    d.anchor,
    call('supersede', [first, newRoot, 'fork run: corrected root']),
  );
  const halted = await job('after an owner supersede');
  check(
    area,
    'job sees the superseded root: halts, critical alert, sends nothing',
    `halted;root-mismatch:${F};0`,
    `${halted.state};${alerts.find((k) => k.startsWith('receipts:root-mismatch'))?.slice(9)};${halted.mined.length}`,
  );
  check(area, 'first hour marked mismatch', 'mismatch', String((await getHour(F))?.status));
  await safeExec(
    fork,
    area,
    'owner Safe: supersede with no reason (NoReason)',
    d.ownerSafe,
    owners,
    d.anchor,
    call('supersede', [first, root, '']),
    'reverted',
  );
  await safeExec(
    fork,
    area,
    'owner Safe: supersede with the same root (SameRoot)',
    d.ownerSafe,
    owners,
    d.anchor,
    call('supersede', [first, newRoot, 'again']),
    'reverted',
  );
  const r2 = await fork.send(
    area,
    'supersede by the anchorer (owner only)',
    a.anchorer,
    { to: d.anchor, data: call('supersede', [first, root, 'x']) },
    'reverted',
  );
  conclude([r2.hash], `contract refused: ${r2.reason}`);
  await safeExec(
    fork,
    area,
    'owner Safe: supersede(first hour) back to the sealed root',
    d.ownerSafe,
    owners,
    d.anchor,
    call('supersede', [first, root, 'fork run: restored']),
  );
  const resumed = await job('after the owner restored the root');
  check(area, 'job resumes once the chain holds the sealed root again', 'ok', resumed.state);
  await settle();
  await job('safe block reached again');
  check(area, 'first hour anchored again', 'anchored', String((await getHour(F))?.status));
  const hist = await read<Hex[]>('history', [first]);
  check(
    area,
    'history(first hour) = [sealed root, correction]; rootOf = sealed root',
    `${root},${newRoot};${root}`,
    `${hist.join()};${await read<Hex>('rootOf', [first])}`,
  );
  check(area, 'isAnchored(first+2)', 'true', String(await read<boolean>('isAnchored', [first + 2n])));
  const watch = await job('without a key', null);
  check(area, 'job without a key only watches', 'watching;0', `${watch.state};${watch.mined.length}`);
  meta.anchorAlerts = alerts;
  await closeRedis();
  await closeDb();
}

// ------------------------------------------------------------------ report

function writeOut(error: string | null) {
  mkdirSync(OUT_DIR, { recursive: true });
  const json = JSON.stringify(
    { meta, error, txs: log.txs, checks: log.checks },
    (_k, v) => (typeof v === 'bigint' ? v.toString() : v),
    2,
  );
  writeFileSync(join(OUT_DIR, 'result.json'), json);
  const md: string[] = [];
  md.push('| # | chain | area | what | from | to | gas used | status | hash (fork) | concluded |');
  md.push('|---|---|---|---|---|---|---|---|---|---|');
  const short = (x: string) => `${x.slice(0, 6)}…${x.slice(-4)}`;
  const name = (x: string) => {
    const l = x.toLowerCase();
    for (const [k, v] of Object.entries(a)) if (v.address.toLowerCase() === l) return k;
    for (const k of ['ownerSafe', 'feeSafe', 'checkout', 'anchor', 'passkeyAccount'])
      if (String(meta[k] ?? '').toLowerCase() === l) return k;
    if (l === DEPOSITORY.toLowerCase()) return 'depository';
    if (l === USDG.toLowerCase()) return 'USDG';
    if (l === PERMIT2.toLowerCase()) return 'Permit2';
    if (l === ARB_USDC.toLowerCase()) return 'USDC (Arbitrum)';
    if (l === '0x0000000071727de22e5e9d8baf0edac6f37da032') return 'EntryPoint';
    if (l === '0x4e1dcf7ad4e460cfd30791ccc4f9c8a4f820ec67') return 'Safe factory';
    return short(x);
  };
  for (const t of log.txs)
    md.push(
      `| ${t.n} | ${t.chain} | ${t.area} | ${t.what} | ${name(t.from)} | ${name(t.to)} | ${t.gasUsed} | ${t.status} | \`${t.hash}\` | ${t.concluded.replaceAll('|', '/')} |`,
    );
  md.push('', '| area | check | expected | got | ok |', '|---|---|---|---|---|');
  for (const c of log.checks)
    md.push(`| ${c.area} | ${c.what} | ${c.expected} | ${c.got} | ${c.ok ? 'yes' : 'NO'} |`);
  md.push('', ...log.findings.map((f, i) => `F${i + 1}. ${f}`));
  writeFileSync(join(OUT_DIR, 'tables.md'), `${md.join('\n')}\n`);
}

async function main() {
  mkdirSync(dirname(join(CONTRACTS, RECORD)), { recursive: true });
  let error: string | null = null;
  try {
    const d = await phaseDeploy();
    await phaseOwner(d);
    await phaseApp(d);
    await phaseAnchor(d);
  } catch (e) {
    error = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
    console.error(`fork-run: FAILED: ${revertReason(e)}\n${error}`);
  }
  writeOut(error);
  const bad = log.checks.filter((c) => !c.ok);
  console.log(
    `fork-run: ${log.txs.length} transactions, ${log.checks.length} checks, ${bad.length} failed${error ? ', stopped on an error' : ''}`,
  );
  console.log(`fork-run: results in ${OUT_DIR}/result.json and tables.md`);
  process.exit(error || bad.length ? 1 : 0);
}

await main();
