// biome-ignore-all lint/style/noNonNullAssertion: the fixture's step and item indexes are fixed
// biome-ignore-all lint/suspicious/noExplicitAny: tests rewrite the raw Relay order on purpose
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  http,
  keccak256,
  parseAbi,
  parseEventLogs,
  parseSignature,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import fixture from '../../../test/fixtures/relay-quote-usdg-bsc';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { closeRedis, getRedis } from '../../lib/redis';
import {
  checkoutPayAbi,
  contractFromWire,
  DecodeRefused,
  decodeCheckoutBatch,
  type PermitTypedData,
} from '../../shared/decode';
import { advanceOrder, orderDeps, orderSettings } from '../orders/advance';
import { checkContractLanded } from '../orders/landed';
import { submitTx } from '../orders/repository';
import { type RelayQuote, RelayQuoteResponse, relayDeps } from '../relay/client';
import {
  checkoutEventsAbi,
  contractDeps,
  depositoryEventsAbi,
  hashOrder,
  resetPermitDomainCache,
} from './contract';
import { depositoryAbi } from './guard';
import { checkoutSettings, createCheckout } from './service';

// KestrelCheckout on a LOCAL anvil fork of Robinhood Chain (never a real network):
//   anvil --fork-url https://rpc.mainnet.chain.robinhood.com --chain-id 4663 --port 8643
//   ANVIL_URL=http://127.0.0.1:8643 KESTREL_CHECKOUT_ARTIFACT=<forge out>/KestrelCheckout.sol/KestrelCheckout.json \
//     TEST_DATABASE_URL=... REDIS_URL=... bun test src/modules/checkout/checkout.int.test.ts
// The order is built by the real service, the permit is signed with an anvil test key (those keys are public and
// swept on the live chain: local fork only), payWithPermit is sent, and the landed rule runs on the real receipt.

const ANVIL_URL = process.env.ANVIL_URL ?? '';
const ARTIFACT = process.env.KESTREL_CHECKOUT_ARTIFACT ?? '';
const enabled = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(ANVIL_URL) && existsSync(ARTIFACT);

const USDG = config.USDG_ADDRESS.toLowerCase() as Hex;
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31' as const;
const FEE_SAFE = '0x00000000000000000000000000000000000fee05' as const;
const MNEMONIC = 'test test test test test test test test test test test junk'; // anvil's public test mnemonic
const deployer = mnemonicToAccount(MNEMONIC, { addressIndex: 0 });
const buyer = mnemonicToAccount(MNEMONIC, { addressIndex: 1 });
const buyer2 = mnemonicToAccount(MNEMONIC, { addressIndex: 2 });

function quoteFor(p: {
  buyer: string;
  recipient: string;
  outUnits: bigint;
  amountIn: bigint;
  id: Hex;
}): RelayQuote {
  const q = RelayQuoteResponse.parse(structuredClone(fixture)) as RelayQuote & { protocol: { v2: any } };
  const v2 = q.protocol.v2;
  v2.orderId = p.id;
  // each quote its own Relay request id (stored unique per order)
  const requestId = keccak256(p.id);
  for (const s of q.steps) s.requestId = requestId;
  (q as { requestId?: string }).requestId = requestId;
  q.details.recipient = p.recipient;
  q.details.currencyIn.amount = p.amountIn.toString();
  q.details.currencyOut.amount = p.outUnits.toString();
  v2.paymentDetails.amount = p.amountIn.toString();
  v2.orderData.inputs[0].payment.amount = p.amountIn.toString();
  for (const r of v2.orderData.inputs[0].refunds)
    r.recipient = r.chainId === 'robinhood' ? p.buyer : p.recipient;
  v2.orderData.output.payments[0].recipient = p.recipient;
  v2.orderData.output.payments[0].minimumAmount = p.outUnits.toString();
  const [approve, deposit] = q.steps.map((s) => s.items[0]!.data);
  approve!.data = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'approve',
    args: [DEPOSITORY, p.amountIn],
  });
  deposit!.data = encodeFunctionData({
    abi: depositoryAbi,
    functionName: 'depositErc20',
    args: [p.buyer as Hex, USDG, p.amountIn, p.id],
  });
  return q;
}

describe.if(enabled)('KestrelCheckout on a local fork of 4663', () => {
  const chain = {
    id: 4663,
    name: 'robinhood-fork',
    nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [ANVIL_URL] } },
  } as const;
  const pub = createPublicClient({ chain, transport: http(ANVIL_URL) });
  const testClient = createTestClient({ chain, mode: 'anvil', transport: http(ANVIL_URL) });
  const deployerWallet = createWalletClient({ chain, account: deployer, transport: http(ANVIL_URL) });
  const buyerWallet = createWalletClient({ chain, account: buyer, transport: http(ANVIL_URL) });
  const realFetch = relayDeps.fetch;
  const realSafe = checkoutSettings.feeSafe;
  const realContract = { ...contractDeps };
  const realOrderDeps = { ...orderDeps };
  const realCheckout = orderSettings.checkout;
  let checkout: Hex;
  let snapshot: Hex;

  beforeAll(async () => {
    snapshot = await testClient.snapshot();
    await runMigrations(config.DATABASE_URL);
    await getDb().execute(
      sql`TRUNCATE audit_log, refunds, receipts, ledger_entries, cards, provider_events, built_ops, orders RESTART IDENTITY CASCADE`,
    );
    const redis = getRedis();
    const keys = [...(await redis.keys('checkout:*')), ...(await redis.keys('fraud:vel:*'))];
    if (keys.length) await redis.del(...keys);

    // deploy the contract as built from contracts/src (payer in the Order)
    const artifact = JSON.parse(readFileSync(ARTIFACT, 'utf8')) as {
      abi: unknown[];
      bytecode: { object: Hex };
    };
    const hash = await deployerWallet.deployContract({
      abi: artifact.abi,
      bytecode: artifact.bytecode.object,
      args: [deployer.address, config.PERMIT2_ADDRESS, USDG, FEE_SAFE, DEPOSITORY],
    });
    const r = await pub.waitForTransactionReceipt({ hash });
    checkout = r.contractAddress!.toLowerCase() as Hex;

    // 100 USDG for the buyer from a holder (the depository), impersonated on the fork only
    await testClient.setBalance({ address: DEPOSITORY, value: 10n ** 18n });
    await testClient.impersonateAccount({ address: DEPOSITORY });
    const holder = createWalletClient({ chain, account: DEPOSITORY, transport: http(ANVIL_URL) });
    await pub.waitForTransactionReceipt({
      hash: await holder.writeContract({
        address: USDG,
        abi: erc20Abi,
        functionName: 'transfer',
        args: [buyer.address, 100_000_000n],
      }),
    });
    await testClient.stopImpersonatingAccount({ address: DEPOSITORY });

    checkoutSettings.feeSafe = () => FEE_SAFE;
    contractDeps.checkout = () => checkout;
    contractDeps.read = (async (fn: 'name' | 'DOMAIN_SEPARATOR' | 'nonces', args: readonly unknown[] = []) =>
      pub.readContract({
        address: USDG,
        abi: parseAbi([
          'function name() view returns (string)',
          'function DOMAIN_SEPARATOR() view returns (bytes32)',
          'function nonces(address owner) view returns (uint256)',
        ]),
        functionName: fn,
        args: args as never,
      })) as typeof contractDeps.read;
    resetPermitDomainCache();
    let n = 0;
    relayDeps.fetch = async (_url, init) => {
      const b = JSON.parse(String(init?.body));
      const out = BigInt(b.amount);
      const id = `0x${(++n).toString(16).padStart(8, '0')}${'5a'.repeat(28)}` as Hex;
      const q = quoteFor({
        buyer: b.user,
        recipient: b.recipient,
        outUnits: out,
        amountIn: out / 10n ** 12n + 40_000n,
        id,
      });
      return new Response(JSON.stringify(q), { status: 200 });
    };
    orderSettings.checkout = () => checkout;
    orderDeps.receipts = () => pub as never;
    orderDeps.relayStatus = async () => 'pending';
    orderDeps.alert = async () => false;
  });
  afterAll(async () => {
    relayDeps.fetch = realFetch;
    checkoutSettings.feeSafe = realSafe;
    Object.assign(contractDeps, realContract);
    Object.assign(orderDeps, realOrderDeps);
    orderSettings.checkout = realCheckout;
    resetPermitDomainCache();
    if (snapshot) await testClient.revert({ id: snapshot });
    await closeRedis();
    await closeDb();
  });

  test('service order -> permit signature -> payWithPermit -> landed; a tampered order does not land', async () => {
    const o = await createCheckout({
      buyer: buyer.address.toLowerCase() as Hex,
      productId: 'visa-us-virtual',
      amountMicros: 50_000_000n,
      recipientEmail: 'fork@example.com',
    });
    const c = o.contract!;
    expect(c).toBeDefined();
    const mode = contractFromWire({ order: c.order, permitTypedData: c.permitTypedData });

    // our order hash is the contract's own hashOrder
    const onChainHash = await pub.readContract({
      address: checkout,
      abi: parseAbi([
        'struct Order { bytes32 orderId; bytes32 relayRequestId; address payer; address depository; uint256 depositAmount; uint256 feeAmount; address feeSafe; uint256 deadline; }',
        'function hashOrder(Order order) view returns (bytes32)',
      ]),
      functionName: 'hashOrder',
      args: [
        {
          ...mode.order,
          payer: mode.order.payer as Hex,
          depository: mode.order.depository as Hex,
          feeSafe: mode.order.feeSafe as Hex,
        },
      ],
    });
    expect(onChainHash).toBe(c.orderHash);
    expect(hashOrder(mode.order)).toBe(c.orderHash);

    // the buyer signs the permit exactly as served, then fills v, r, s
    const p = mode.permit as PermitTypedData;
    const signature = await buyer.signTypedData({
      domain: { ...p.domain, verifyingContract: p.domain.verifyingContract as Hex },
      types: { Permit: p.types.Permit!.map((f) => ({ ...f })) },
      primaryType: 'Permit',
      message: { ...p.message, owner: p.message.owner as Hex, spender: p.message.spender as Hex },
    });
    const sig = parseSignature(signature);
    const [order, deadline] = decodeFunctionData({ abi: checkoutPayAbi, data: c.call.data }).args;
    const data = encodeFunctionData({
      abi: checkoutPayAbi,
      functionName: 'payWithPermit',
      args: [order, deadline, Number(sig.v ?? BigInt(sig.yParity + 27)), sig.r, sig.s],
    });
    const allowed = {
      buyer: buyer.address,
      usdg: USDG,
      depositories: [DEPOSITORY],
      feeSafe: FEE_SAFE,
      checkout,
    };
    // decode before sign on the filled call, as the site does
    expect(
      decodeCheckoutBatch([{ to: c.call.to, data, value: 0n }], allowed, BigInt(o.total), 'USDG', mode)
        .totalOut,
    ).toBe(BigInt(o.total));

    const usdgBefore = await pub.readContract({
      address: USDG,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [FEE_SAFE],
    });
    const tx = await buyerWallet.sendTransaction({ to: checkout, data, value: 0n });
    const receipt = await pub.waitForTransactionReceipt({ hash: tx });
    expect(receipt.status).toBe('success');
    expect(
      (await pub.readContract({
        address: USDG,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [FEE_SAFE],
      })) - usdgBefore,
    ).toBe(BigInt(o.kestrelFeeMicros));

    // the depository's event names the buyer (the depositor argument), not the checkout that called it
    const [dep] = parseEventLogs({
      abi: depositoryEventsAbi,
      logs: receipt.logs.filter((l) => l.address.toLowerCase() === DEPOSITORY),
    });
    expect(dep!.args.from.toLowerCase()).toBe(buyer.address.toLowerCase());
    expect(dep!.args.id).toBe(mode.order.relayRequestId);
    const [rcpt] = parseEventLogs({ abi: checkoutEventsAbi, logs: receipt.logs });
    expect(rcpt!.args.orderHash).toBe(c.orderHash);

    // the 6-point rule on the real receipt
    const x = {
      checkout,
      usdg: USDG,
      buyer: buyer.address,
      orderHash: c.orderHash,
      depositId: mode.order.relayRequestId,
      depository: DEPOSITORY,
      depositAmount: mode.order.depositAmount,
      feeSafe: FEE_SAFE,
      feeAmount: mode.order.feeAmount,
      allowedDepositories: [DEPOSITORY],
    };
    expect(checkContractLanded(receipt, x)).toEqual({ landed: true, blockNumber: receipt.blockNumber });
    // a tampered order (another deposit amount) has another hash: not landed
    const tampered = { ...mode.order, depositAmount: mode.order.depositAmount + 1n };
    expect(checkContractLanded(receipt, { ...x, orderHash: hashOrder(tampered) })).toEqual({
      landed: false,
      reason: 'order_hash_mismatch',
    });
    expect(checkContractLanded(receipt, { ...x, feeAmount: x.feeAmount - 1n }).landed).toBe(false);
    expect(checkContractLanded(receipt, { ...x, buyer: deployer.address }).landed).toBe(false);
    expect(checkContractLanded(receipt, { ...x, checkout: FEE_SAFE }).landed).toBe(false);

    // and through the worker: one hash, rebuilt order, landed
    await submitTx(o.orderId, tx);
    expect(await advanceOrder(o.orderId)).toBe('landed');
  });

  test('a tampered call is refused before signing, and another sender reverts on chain', async () => {
    const o = await createCheckout({
      buyer: buyer2.address.toLowerCase() as Hex,
      productId: 'visa-us-virtual',
      amountMicros: 20_000_000n,
      recipientEmail: 'fork2@example.com',
    });
    const c = o.contract!;
    const mode = contractFromWire({ order: c.order, permitTypedData: c.permitTypedData });
    const [order, deadline] = decodeFunctionData({ abi: checkoutPayAbi, data: c.call.data }).args;
    const bad = encodeFunctionData({
      abi: checkoutPayAbi,
      functionName: 'payWithPermit',
      args: [{ ...order, feeAmount: order.feeAmount + 1n }, deadline, 27, order.orderId, order.orderId],
    });
    const allowed = {
      buyer: buyer2.address,
      usdg: USDG,
      depositories: [DEPOSITORY],
      feeSafe: FEE_SAFE,
      checkout,
    };
    expect(() =>
      decodeCheckoutBatch([{ to: checkout, data: bad, value: 0n }], allowed, 10n ** 12n, 'USDG', mode),
    ).toThrow(DecodeRefused);
    // someone else sending the buyer's order is refused by the contract (order.payer == msg.sender)
    await expect(
      deployerWallet
        .sendTransaction({ to: checkout, data: c.call.data, value: 0n, gas: 500_000n })
        .then((h) => pub.waitForTransactionReceipt({ hash: h }).then((r) => r.status)),
    ).resolves.toBe('reverted');
  });
});
