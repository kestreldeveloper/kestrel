// Fork-run helpers: the local anvil forks, the derived test accounts, every transaction sent (with its receipt) and
// every check made. Nothing here talks to a real network for a send: each Fork refuses any URL that is not
// http://127.0.0.1:<port>, and checks the chain id and that the node is anvil before the first send.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  type Abi,
  type Address,
  BaseError,
  createPublicClient,
  createTestClient,
  createWalletClient,
  decodeErrorResult,
  defineChain,
  encodeFunctionData,
  type Hex,
  http,
  type LocalAccount,
  parseAbi,
  type TransactionReceipt,
  zeroAddress,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { kestrelCheckoutAbi, receiptAnchorAbi } from '../../src/shared/abi';

/** anvil's public test mnemonic: its keys are public and swept on the live chain, so they are fork-only. */
export const MNEMONIC = 'test test test test test test test test test test test junk';

/** Derivation indexes per role (away from anvil's default 0..9, which other local tests use). */
export const ROLE = {
  deployer: 40,
  owner1: 41,
  owner2: 42,
  owner3: 43,
  fee1: 44,
  fee2: 45,
  fee3: 46,
  buyerPermit: 47,
  buyerDirect: 48,
  buyerEth: 49,
  buyerPermit2: 50,
  anchorer: 51,
  bundler: 52,
  stranger: 53,
  buyerTopup: 54,
  buyerRefund: 55,
  anchorer2: 56,
  buyerBulk: 57,
} as const;
export type Role = keyof typeof ROLE;
export const account = (role: Role): LocalAccount =>
  mnemonicToAccount(MNEMONIC, { addressIndex: ROLE[role] });

export const CONTRACTS = resolve(import.meta.dir, '../../../contracts');
export const USDG: Address = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
export const DEPOSITORY: Address = '0x4cD00E387622C35bDDB9b4c962C136462338BC31';
export const PERMIT2: Address = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
export const SAFE_L2: Address = '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762';
export const SAFE_FACTORY: Address = '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67';
export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';

export type TxRow = {
  n: number;
  chain: string;
  area: string;
  what: string;
  from: string;
  to: string;
  hash: Hex;
  gasUsed: bigint;
  status: 'success' | 'reverted';
  /** What the app (or the contract, for a refusal) concluded about this transaction. */
  concluded: string;
};
export type Check = { area: string; what: string; expected: string; got: string; ok: boolean };

export const log = { txs: [] as TxRow[], checks: [] as Check[], findings: [] as string[] };

/** Something the run found that needs a decision (it does not fail the run). */
export function finding(text: string): void {
  log.findings.push(text);
  console.log(`FINDING ${text}`);
}

export function check(area: string, what: string, expected: string, got: string): boolean {
  const ok = expected === got;
  log.checks.push({ area, what, expected, got, ok });
  console.log(`${ok ? 'ok  ' : 'FAIL'} [${area}] ${what}: expected ${expected}, got ${got}`);
  return ok;
}

/** Sets the app's conclusion on the transaction row(s) with these hashes. */
export function conclude(hashes: string[], text: string): void {
  for (const r of log.txs)
    if (hashes.some((h) => h.toLowerCase() === r.hash.toLowerCase())) r.concluded = text;
}

const ERROR_ABI = [
  ...kestrelCheckoutAbi,
  ...receiptAnchorAbi,
  ...parseAbi([
    'error FailedOp(uint256 opIndex, string reason)',
    'error FailedOpWithRevert(uint256 opIndex, string reason, bytes inner)',
  ]),
] as Abi;

/** The custom error name (and Error(string) text) inside a revert, or the short message. */
export function revertReason(e: unknown): string {
  let data: Hex | undefined;
  if (e instanceof BaseError)
    e.walk((x) => {
      const d = (x as { data?: unknown }).data;
      if (typeof d === 'string' && d.startsWith('0x') && d.length >= 10) data = d as Hex;
      else if (d && typeof d === 'object' && typeof (d as { data?: unknown }).data === 'string')
        data = (d as { data: Hex }).data;
      return false;
    });
  if (data) {
    try {
      const r = decodeErrorResult({ abi: ERROR_ABI, data });
      return r.args?.length ? `${r.errorName}(${r.args.map(String).join(', ')})` : r.errorName;
    } catch {
      return `revert ${data.slice(0, 10)}`;
    }
  }
  return e instanceof BaseError ? e.shortMessage : String(e);
}

type Send = { to: Address; data?: Hex; value?: bigint; gas?: bigint };

export class Fork {
  readonly chain;
  readonly pub;
  readonly test;
  private checked = false;

  constructor(
    readonly url: string,
    readonly chainId: number,
    readonly name: string,
  ) {
    // sends go to this machine only
    if (!/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(url))
      throw new Error(`refusing ${url}: sends go only to http://127.0.0.1:<port>`);
    this.chain = defineChain({
      id: chainId,
      name,
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [url] } },
    });
    this.pub = createPublicClient({ chain: this.chain, transport: http(url) });
    this.test = createTestClient({ chain: this.chain, mode: 'anvil', transport: http(url) });
  }

  /** The node must be anvil and on the expected chain; checked once before the first send (and again on demand). */
  async assertLocalFork(): Promise<void> {
    const version = await this.pub.request({ method: 'web3_clientVersion' as never });
    if (!String(version).toLowerCase().includes('anvil'))
      throw new Error(`${this.url} is not anvil (${String(version)}): refusing to send`);
    const id = await this.pub.getChainId();
    if (id !== this.chainId) throw new Error(`${this.url} has chain id ${id}, expected ${this.chainId}`);
    this.checked = true;
  }

  wallet(from: LocalAccount | Address) {
    return createWalletClient({ chain: this.chain, account: from, transport: http(this.url) });
  }

  /** Sends one transaction and records it. `expect` reverted: sent with a fixed gas so it is mined and recorded. */
  async send(
    area: string,
    what: string,
    from: LocalAccount | Address,
    tx: Send,
    expect: 'success' | 'reverted' = 'success',
  ): Promise<{ hash: Hex; receipt: TransactionReceipt; reason: string | null }> {
    if (!this.checked) await this.assertLocalFork();
    const sender = typeof from === 'string' ? from : from.address;
    let reason: string | null = null;
    if (expect === 'reverted') {
      try {
        await this.pub.call({ account: sender, to: tx.to, data: tx.data, value: tx.value });
        reason = 'did not revert in simulation';
      } catch (e) {
        reason = revertReason(e);
      }
    }
    const hash = await this.wallet(from).sendTransaction({
      to: tx.to,
      data: tx.data,
      value: tx.value ?? 0n,
      ...(tx.gas || expect === 'reverted' ? { gas: tx.gas ?? 1_500_000n } : {}),
    } as never);
    const receipt = await this.pub.waitForTransactionReceipt({ hash });
    this.record(area, what, receipt, reason ? `contract refused: ${reason}` : '');
    if (receipt.status !== expect)
      throw new Error(`${area}: ${what}: status ${receipt.status}, expected ${expect} (${hash})`);
    return { hash, receipt, reason };
  }

  /** Records a transaction sent by something else (forge, a bundler) from its receipt. */
  record(area: string, what: string, receipt: TransactionReceipt, concluded = ''): void {
    log.txs.push({
      n: log.txs.length + 1,
      chain: this.name,
      area,
      what,
      from: receipt.from,
      to: receipt.to ?? receipt.contractAddress ?? zeroAddress,
      hash: receipt.transactionHash,
      gasUsed: receipt.gasUsed,
      status: receipt.status,
      concluded,
    });
  }

  async fundEth(addresses: Address[], wei = 10n ** 20n): Promise<void> {
    for (const a of addresses) await this.test.setBalance({ address: a, value: wei });
  }

  /** ERC-20 from a real holder, impersonated on this fork only. */
  async fundToken(area: string, token: Address, holder: Address, to: Address, amount: bigint): Promise<Hex> {
    await this.test.setBalance({ address: holder, value: 10n ** 18n });
    await this.test.impersonateAccount({ address: holder });
    try {
      const { hash } = await this.send(area, `fund ${amount} units to ${to} (impersonated holder)`, holder, {
        to: token,
        data: encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [to, amount] }),
      });
      return hash;
    } finally {
      await this.test.stopImpersonatingAccount({ address: holder });
    }
  }

  async balanceOf(token: Address, who: Address): Promise<bigint> {
    return this.pub.readContract({ address: token, abi: erc20, functionName: 'balanceOf', args: [who] });
  }
}

export const erc20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function nonces(address owner) view returns (uint256)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
]);

// ------------------------------------------------------------------ Safe 1.4.1 (official factory and SafeL2 on 4663)

export const safeAbi = parseAbi([
  'function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
  'function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address proxy)',
  'function nonce() view returns (uint256)',
  'function getThreshold() view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 nonce) view returns (bytes32)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
]);

/** A real Safe proxy from the official 1.4.1 factory with the SafeL2 singleton (the deploy script requires one). */
export async function makeSafe(
  fork: Fork,
  area: string,
  label: string,
  owners: LocalAccount[],
  threshold: number,
  salt: bigint,
  sender: LocalAccount,
): Promise<Address> {
  const init = encodeFunctionData({
    abi: safeAbi,
    functionName: 'setup',
    args: [
      owners.map((o) => o.address),
      BigInt(threshold),
      zeroAddress,
      '0x',
      zeroAddress,
      zeroAddress,
      0n,
      zeroAddress,
    ],
  });
  const args = [SAFE_L2, init, salt] as const;
  const { result } = await fork.pub.simulateContract({
    account: sender.address,
    address: SAFE_FACTORY,
    abi: safeAbi,
    functionName: 'createProxyWithNonce',
    args,
  });
  await fork.send(area, `create ${label} (${threshold}-of-${owners.length} Safe 1.4.1)`, sender, {
    to: SAFE_FACTORY,
    data: encodeFunctionData({ abi: safeAbi, functionName: 'createProxyWithNonce', args }),
  });
  return result;
}

/**
 * execTransaction signed by `signers` (ECDSA over the Safe transaction hash, sorted by owner address) and sent by the
 * first signer. safeTxGas 0: a failing inner call reverts the whole transaction (GS013), which is what the refusal
 * rows rely on.
 */
export async function safeExec(
  fork: Fork,
  area: string,
  what: string,
  safe: Address,
  signers: LocalAccount[],
  to: Address,
  data: Hex,
  expect: 'success' | 'reverted' = 'success',
) {
  const nonce = await fork.pub.readContract({ address: safe, abi: safeAbi, functionName: 'nonce' });
  const txHash = await fork.pub.readContract({
    address: safe,
    abi: safeAbi,
    functionName: 'getTransactionHash',
    args: [to, 0n, data, 0, 0n, 0n, 0n, zeroAddress, zeroAddress, nonce],
  });
  const sorted = [...signers].sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1));
  const sigs: Hex[] = [];
  for (const s of sorted) {
    if (!s.sign) throw new Error('signer cannot sign a hash');
    sigs.push(await s.sign({ hash: txHash }));
  }
  const signatures = `0x${sigs.map((x) => x.slice(2)).join('')}` as Hex;
  const sender = signers[0];
  if (!sender) throw new Error('no signer');
  const res = await fork.send(
    area,
    what,
    sender,
    {
      to: safe,
      data: encodeFunctionData({
        abi: safeAbi,
        functionName: 'execTransaction',
        args: [to, 0n, data, 0, 0n, 0n, 0n, zeroAddress, zeroAddress, signatures],
      }),
    },
    expect,
  );
  if (expect === 'reverted') {
    // the Safe wraps the inner error in GS013; name the inner one from a direct simulation as the Safe
    try {
      await fork.pub.call({ account: safe, to, data });
    } catch (e) {
      res.reason = revertReason(e);
      const row = log.txs.find((r) => r.hash === res.hash);
      if (row) row.concluded = `contract refused: ${res.reason} (inner call; the Safe reverts with GS013)`;
    }
  }
  return res;
}

// ------------------------------------------------------------------ forge

/** Keeps the deploy and its simulation in one UTC hour (the anchor's FIRST_HOUR is read in the simulation). */
export async function roomInHour(fork: Fork): Promise<void> {
  await fork.test.mine({ blocks: 1 });
  const b = await fork.pub.getBlock();
  if (Number(b.timestamp % 3600n) > 3300) {
    await fork.test.setNextBlockTimestamp({ timestamp: (b.timestamp / 3600n + 1n) * 3600n + 30n });
    await fork.test.mine({ blocks: 1 });
  }
}

export type ForgeResult = { code: number; out: string };

/** Runs `forge script` in contracts/ against the fork. Broadcasts sign with the derived deployer (mnemonic index). */
export function forgeScript(
  fork: Fork,
  script: string,
  env: Record<string, string>,
  broadcast: { mnemonicIndex: number; sender: Address } | null,
  sig?: string,
): ForgeResult {
  const args = ['forge', 'script', script, '--rpc-url', fork.url, ...(sig ? ['--sig', sig] : [])];
  if (broadcast)
    args.push(
      '--broadcast',
      '--mnemonics',
      MNEMONIC,
      '--mnemonic-indexes',
      String(broadcast.mnemonicIndex),
      '--sender',
      broadcast.sender,
    );
  const r = Bun.spawnSync(args, {
    cwd: CONTRACTS,
    env: {
      ...process.env,
      NO_COLOR: '1',
      // broadcast logs stay in the gitignored cache, never next to a real deployment's
      FOUNDRY_BROADCAST: 'cache/fork-run/broadcast',
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: r.exitCode ?? 1, out: `${r.stdout.toString()}\n${r.stderr.toString()}` };
}

/** Transaction hashes of the last broadcast of `script` (in the cache broadcast folder). */
export function broadcastHashes(script: string, chainId: number): Hex[] {
  const file = join(CONTRACTS, 'cache/fork-run/broadcast', script, String(chainId), 'run-latest.json');
  if (!existsSync(file)) return [];
  const j = JSON.parse(readFileSync(file, 'utf8')) as { transactions?: { hash?: string }[] };
  return (j.transactions ?? []).map((t) => t.hash).filter((h): h is Hex => typeof h === 'string');
}

/** The VerifyDeploy verdict line, or the VerifyFailed / custom error text. */
export function verdict(r: ForgeResult): string {
  const ok = r.out.match(/VerifyDeploy: OK[^\n]*/);
  if (r.code === 0 && ok) return ok[0].trim();
  const failed = r.out.match(/VerifyFailed\("([^"]+)"\)/);
  if (failed) return `VerifyFailed: ${failed[1]}`;
  const custom = r.out.match(
    /(WrongAddress|NoCodeAt|NotASafe|WrongCodehash|SameAddress|ZeroConfig|UnsupportedChain|PostDeployCheckFailed|Delegated7702)\([^\n]*\)/,
  );
  if (custom) return custom[0].trim();
  const any = r.out.match(/Error[^\n]*/);
  return `exit ${r.code}: ${any ? any[0].slice(0, 160) : 'no error line'}`;
}
