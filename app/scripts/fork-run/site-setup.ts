// Prepares the local copy of Robinhood Chain for the site stack (web/checks/fork-site.sh): the owner and fee Safes,
// Deploy.s.sol and VerifyDeploy.s.sol as for a real deployment, and fresh wallets with test money. The wallets are new
// random keys on every run, written only to the stack file (mode 600, gitignored); no key is ever printed.
//   FORK_URL=http://127.0.0.1:18710 SITE_STACK_FILE=... bun scripts/fork-run/site-setup.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Address, encodeFunctionData, erc20Abi, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  account,
  CONTRACTS,
  DEPOSITORY,
  Fork,
  forgeScript,
  makeSafe,
  PERMIT2,
  ROLE,
  roomInHour,
  USDG,
  verdict,
} from './chain';

/** The batch executor a browser wallet delegates to for EIP-5792 (EIP7702StatelessDeleGator, live on 4663). */
const BATCHER: Address = '0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B';
const RECORD = 'cache/deployments/fork-site.json';
const out = process.env.SITE_STACK_FILE;
if (!out) throw new Error('SITE_STACK_FILE is not set');
const fork = new Fork(process.env.FORK_URL ?? '', 4663, 'robinhood-fork');
await fork.assertLocalFork();

const roles = ['deployer', 'owner1', 'owner2', 'owner3', 'fee1', 'fee2', 'fee3', 'anchorer'] as const;
const a = Object.fromEntries(roles.map((r) => [r, account(r)])) as Record<
  (typeof roles)[number],
  ReturnType<typeof account>
>;
// these test accounts are public: on the real chain some carry a sweeper delegation, cleared on the copy only
for (const x of Object.values(a)) await fork.test.setCode({ address: x.address, bytecode: '0x' });
await fork.fundEth(Object.values(a).map((x) => x.address));

const ownerSafe = await makeSafe(
  fork,
  'setup',
  'owner Safe',
  [a.owner1, a.owner2, a.owner3],
  2,
  4663_11n,
  a.deployer,
);
const feeSafe = await makeSafe(fork, 'setup', 'fee Safe', [a.fee1, a.fee2, a.fee3], 2, 4663_12n, a.deployer);
mkdirSync(join(CONTRACTS, dirname(RECORD)), { recursive: true });
await roomInHour(fork);
const deployed = forgeScript(
  fork,
  'script/Deploy.s.sol',
  {
    KESTREL_OWNER_SAFE: ownerSafe,
    KESTREL_FEE_SAFE: feeSafe,
    KESTREL_USDG: USDG,
    KESTREL_RELAY_DEPOSITORY: DEPOSITORY,
    KESTREL_ANCHORER: a.anchorer.address,
    KESTREL_DEPLOYMENT_FILE: RECORD,
  },
  { mnemonicIndex: ROLE.deployer, sender: a.deployer.address },
);
if (deployed.code !== 0) throw new Error(`Deploy.s.sol failed:\n${deployed.out.slice(-3000)}`);
const verified = verdict(
  forgeScript(fork, 'script/VerifyDeploy.s.sol', { KESTREL_DEPLOYMENT_FILE: RECORD }, null),
);
if (!verified.startsWith('VerifyDeploy: OK')) throw new Error(verified);
const record = JSON.parse(readFileSync(join(CONTRACTS, RECORD), 'utf8')) as { checkout: Address };

// name -> [USDG micros, wei]
const FUNDS: Record<string, [bigint, bigint]> = {
  hand: [500_000_000n, 10n ** 18n],
  noUsdg: [1_000_000n, 10n ** 17n],
  noEth: [0n, 10n ** 15n],
  onlyFirst: [15_000_000n, 10n ** 17n],
};
for (const w of [390, 1280])
  for (const p of ['batchUsdg', 'permitUsdg', 'batchEth', 'plainEth'])
    FUNDS[`${p}${w}`] = [200_000_000n, 10n ** 18n];
const wallets: Record<string, { address: Address; key: Hex }> = {};
for (const [name, [usdg, wei]] of Object.entries(FUNDS)) {
  const key = generatePrivateKey();
  const { address } = privateKeyToAccount(key);
  wallets[name] = { address, key };
  await fork.fundEth([address], wei);
  if (usdg > 0n) await fork.fundToken('fund', USDG, DEPOSITORY, address, usdg);
}
// The public RPC forgets the forked block's state after about ten minutes: every slot a payment reads is fetched now,
// and anvil keeps it.
const read = (functionName: 'allowance' | 'balanceOf', args: Address[]) =>
  fork.pub.readContract({ address: USDG, abi: erc20Abi, functionName, args: args as never });
for (const { address } of Object.values(wallets)) {
  for (const spender of [DEPOSITORY, record.checkout, PERMIT2]) await read('allowance', [address, spender]);
  await read('balanceOf', [address]);
  await fork.pub.call({
    to: USDG,
    data: encodeFunctionData({
      abi: [
        {
          type: 'function',
          name: 'nonces',
          stateMutability: 'view',
          inputs: [{ type: 'address' }],
          outputs: [{ type: 'uint256' }],
        },
      ],
      functionName: 'nonces',
      args: [address],
    }),
  });
}
await read('allowance', [record.checkout, DEPOSITORY]);
for (const x of [feeSafe, record.checkout, DEPOSITORY]) await read('balanceOf', [x]);
if (!(await fork.pub.getCode({ address: BATCHER }))) throw new Error('the batch executor has no code');

writeFileSync(
  out,
  JSON.stringify({
    checkout: record.checkout,
    feeSafe,
    usdg: USDG,
    depository: DEPOSITORY,
    batcher: BATCHER,
    wallets,
  }),
  { mode: 0o600 },
);
console.log(`deployed: checkout ${record.checkout}, fee Safe ${feeSafe}; ${verified}`);
