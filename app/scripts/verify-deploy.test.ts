// contracts/script/Deploy.s.sol and VerifyDeploy.s.sol end to end on a local anvil (chain 31337): the deploy run with
// --broadcast writes the deployment record (the shape of contracts/test/fixtures/deployment.example.json), and
// VerifyDeploy accepts that record against the chain and refuses a tampered one and the fixture (another chain).
// Nothing leaves this machine: anvil listens on 127.0.0.1 only and its unlocked dev account sends (no key is used).
// Needs forge and anvil on PATH and `forge build` done in contracts/ (the CI app job does both before `bun test`).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const CONTRACTS = resolve(import.meta.dir, '../../contracts');
const PORT = Number(process.env.VERIFY_DEPLOY_ANVIL_PORT ?? 8644);
const RPC = `http://127.0.0.1:${PORT}`;
const DIR = 'cache/deployments'; // read-write in contracts/foundry.toml fs_permissions, gitignored
const FIXTURE = join(CONTRACTS, 'test/fixtures/deployment.example.json');
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';

// anvil's published default accounts 0..2 (addresses only): 0 sends, 1 and 2 stand in for the Safes (allowed on 31337).
const SENDER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const OWNER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const FEE_SAFE = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const USDG = '0x00000000000000000000000000000000000a5d01';
const DEPOSITORY = '0x00000000000000000000000000000000000de901';
const ANCHORER = '0x00000000000000000000000000000000000a4c01';
// The chain clock is set to the middle of an hour, so the simulated and the mined deploy land in the same hour and
// FIRST_HOUR in the record is exact (a real deploy can cross an hour; VerifyDeploy then fails on "first hour").
const MID_HOUR = 1_766_160_000 + 1800;

let anvil: ReturnType<typeof Bun.spawn> | undefined;
const written: string[] = [];

async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result as T;
}

function deployedCode(file: string, contract: string): string {
  const art = JSON.parse(readFileSync(join(CONTRACTS, 'out', file, `${contract}.json`), 'utf8'));
  return art.deployedBytecode.object as string;
}

function forgeScript(script: string, env: Record<string, string>, broadcast: boolean) {
  const args = ['forge', 'script', script, '--rpc-url', RPC];
  if (broadcast) args.push('--broadcast', '--unlocked', '--sender', SENDER);
  const r = Bun.spawnSync(args, {
    cwd: CONTRACTS,
    env: { ...process.env, NO_COLOR: '1', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: r.exitCode, out: `${r.stdout.toString()}\n${r.stderr.toString()}` };
}

function recordPath(name: string): string {
  const rel = `${DIR}/${name}.json`;
  written.push(join(CONTRACTS, rel));
  rmSync(join(CONTRACTS, rel), { force: true });
  return rel;
}

const deployEnv = (file: string) => ({
  KESTREL_OWNER_SAFE: OWNER,
  KESTREL_FEE_SAFE: FEE_SAFE,
  KESTREL_USDG: USDG,
  KESTREL_RELAY_DEPOSITORY: DEPOSITORY,
  KESTREL_ANCHORER: ANCHORER,
  KESTREL_PERMIT2: PERMIT2,
  KESTREL_DEPLOYMENT_FILE: file,
});

beforeAll(async () => {
  for (const bin of ['forge', 'anvil']) {
    if (!Bun.which(bin)) throw new Error(`${bin} is not on PATH (install Foundry 1.8.4)`);
  }
  if (!existsSync(join(CONTRACTS, 'out/Deploy.s.sol/Deploy.json'))) {
    throw new Error('contracts/out is missing: run `forge build` in contracts/ first');
  }
  mkdirSync(join(CONTRACTS, DIR), { recursive: true });
  anvil = Bun.spawn(['anvil', '--host', '127.0.0.1', '--port', String(PORT), '--chain-id', '31337'], {
    stdout: 'ignore',
    stderr: 'pipe',
  });
  for (let i = 0; ; i++) {
    try {
      if ((await rpc<string>('eth_chainId')) === '0x7a69') break;
    } catch {
      if (i > 100) throw new Error(`anvil did not start on ${RPC} (is the port in use?)`);
      await Bun.sleep(100);
    }
  }
  await rpc('anvil_setTime', [MID_HOUR]);
  await rpc('evm_mine');
  // The contracts the deploy checks need code at: real Permit2 runtime, a mock USDG and a mock depository.
  const permit2 = readFileSync(join(CONTRACTS, 'test/fixtures/permit2.runtime.hex'), 'utf8').trim();
  await rpc('anvil_setCode', [PERMIT2, `0x${permit2.replace(/^0x/, '')}`]);
  await rpc('anvil_setCode', [USDG, deployedCode('Mocks.sol', 'MockUSDG')]);
  await rpc('anvil_setCode', [DEPOSITORY, deployedCode('Mocks.sol', 'MockDepository')]);
});

afterAll(() => {
  anvil?.kill();
  for (const f of written) rmSync(f, { force: true });
});

describe('Deploy.s.sol and VerifyDeploy.s.sol on a local anvil', () => {
  test('a dry run (no --broadcast) writes no deployment record', () => {
    const file = recordPath('verify-deploy-dry');
    const r = forgeScript('script/Deploy.s.sol', deployEnv(file), false);
    expect(r.code, r.out).toBe(0);
    expect(existsSync(join(CONTRACTS, file))).toBe(false);
  }, 180_000);

  let record = '';
  test('--broadcast deploys and writes the record in the fixture shape', async () => {
    record = recordPath('verify-deploy-live');
    const r = forgeScript('script/Deploy.s.sol', deployEnv(record), true);
    expect(r.code, r.out).toBe(0);
    const d = JSON.parse(readFileSync(join(CONTRACTS, record), 'utf8'));
    const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8'));
    expect(Object.keys(d).sort()).toEqual(Object.keys(fixture).sort());
    expect(d.chainId).toBe(31337);
    const lower = (a: string) => a.toLowerCase();
    expect(lower(d.owner)).toBe(lower(OWNER));
    expect(lower(d.feeSafe)).toBe(lower(FEE_SAFE));
    expect(lower(d.usdg)).toBe(lower(USDG));
    expect(lower(d.depository)).toBe(lower(DEPOSITORY));
    expect(lower(d.anchorer)).toBe(lower(ANCHORER));
    expect(lower(d.permit2)).toBe(lower(PERMIT2));
    for (const a of [d.checkout, d.anchor])
      expect((await rpc<string>('eth_getCode', [a, 'latest'])).length).toBeGreaterThan(2);
    expect(d.firstHour).toBe(Math.floor(MID_HOUR / 3600));
  }, 180_000);

  test('VerifyDeploy accepts the record against the chain', () => {
    expect(record).not.toBe('');
    const r = forgeScript('script/VerifyDeploy.s.sol', { KESTREL_DEPLOYMENT_FILE: record }, false);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('VerifyDeploy: OK');
  }, 180_000);

  test('VerifyDeploy refuses a tampered record', () => {
    const d = JSON.parse(readFileSync(join(CONTRACTS, record), 'utf8'));
    d.anchorer = OWNER;
    const bad = recordPath('verify-deploy-tampered');
    writeFileSync(join(CONTRACTS, bad), `${JSON.stringify(d, null, 2)}\n`);
    const r = forgeScript('script/VerifyDeploy.s.sol', { KESTREL_DEPLOYMENT_FILE: bad }, false);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('script failed: VerifyFailed("anchorer")');
  }, 180_000);

  test('VerifyDeploy refuses the example fixture (chain 4663) on chain 31337', () => {
    const r = forgeScript(
      'script/VerifyDeploy.s.sol',
      { KESTREL_DEPLOYMENT_FILE: 'test/fixtures/deployment.example.json' },
      false,
    );
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('script failed: VerifyFailed("chain id")');
  }, 180_000);
});
