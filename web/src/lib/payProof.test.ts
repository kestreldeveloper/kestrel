import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  pad,
  parseAbi,
} from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ApiCall, Checkout } from "./api";
import type { PayEntry } from "./payJournal";

// The page was refreshed while the deposit prompt was open. A tab is every module loaded afresh, with the real journal,
// sender and box; the wallet, the storage, the server and the chain are shared.

const BUYER = "0x1111111111111111111111111111111111111111";
const OTHER = "0x3333333333333333333333333333333333333333";
const SAFE = "0x2222222222222222222222222222222222222222";
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const DEP = "0x4cd00e387622c35bddb9b4c962c136462338bc31";
const ORDER = `ord_${"a".repeat(32)}`;
const ID = pad("0x0ab1", { size: 32 });
const AMOUNT = 10_000_000n;
const FEE = 150_000n;
const h = (n: number) => pad(`0x0${n}`, { size: 32 });
const depAbi = parseAbi([
  "function depositErc20(address depositor, address token, uint256 amount, bytes32 id)",
  "function depositNative(address depositor, bytes32 id)",
  "event RelayErc20Deposit(address from, address token, uint256 amount, bytes32 id)",
  "event RelayNativeDeposit(address from, uint256 amount, bytes32 id)",
]);

type Log = { address: Hex; topics: Hex[]; data: Hex; logIndex: number; transactionHash: Hex };
type Tx = { hash: Hex; from: Hex; to: Hex; status: string; at: number; logs: Log[] };
const s = vi.hoisted(() => ({
  prompts: [] as string[],
  /** Answers the nth prompt. */
  wallet: (async () => "0x") as (n: number) => Promise<string>,
  chain: [] as unknown[],
  rpc: "up" as "up" | "down" | "behind",
  ranges: [] as bigint[],
  /** Transactions of the wallet that are not on chain yet. */
  pending: 0,
  status: "built",
  offline: false,
  server: undefined as unknown,
  /** Runs before the server answers. */
  slow: (async () => undefined) as () => Promise<void>,
  told: [] as string[][],
  went: [] as string[],
}));
const T0 = 1_790_000_000_000;
const block = (ms: number) => BigInt(Math.floor((ms - T0) / 100) + 5_000_000);
const mined = () => {
  if (s.rpc === "down") throw new Error("429");
  return s.rpc === "behind" ? [] : (s.chain as Tx[]);
};
const sentBy = (a: string) => mined().filter((t) => t.from.toLowerCase() === a.toLowerCase());
const decodeTopic = (t: Hex) => `0x${t.slice(26)}`.toLowerCase();
const client = {
  getBlock: async (o?: { blockNumber: bigint }) => {
    mined();
    if (!o) return { number: block(Date.now()), timestamp: BigInt(Math.floor(Date.now() / 1000)) };
    return {
      timestamp: BigInt(Math.floor((Number(o.blockNumber - 5_000_000n) * 100 + T0) / 1000)),
    };
  },
  getLogs: async (q: {
    address: string;
    args?: { from: string; to: string };
    fromBlock: bigint;
    toBlock: bigint;
  }) => {
    s.ranges.push(q.toBlock - q.fromBlock);
    return mined()
      .filter((t) => t.status === "success" && block(t.at) >= q.fromBlock)
      .flatMap((t) => t.logs)
      .filter((l) => l.address === q.address.toLowerCase())
      .flatMap((l): (Log & { args: object })[] => {
        if (!q.args) return [{ ...l, args: { id: `0x${l.data.slice(-64)}` } }];
        if (decodeTopic(l.topics[1]) !== q.args.from.toLowerCase()) return [];
        if (decodeTopic(l.topics[2]) !== q.args.to.toLowerCase()) return [];
        return [{ ...l, args: { value: BigInt(l.data) } }];
      });
  },
  getTransaction: async ({ hash }: { hash: string }) => {
    const n = mined().findIndex((x) => x.hash === hash);
    if (n < 0) throw new Error("not found");
    const t = mined()[n]!;
    return { ...t, nonce: 5 + sentBy(t.from).indexOf(t) };
  },
  getTransactionCount: async (o: { address: string; blockTag: string }) =>
    5 + sentBy(o.address).length + (o.blockTag === "pending" ? s.pending : 0),
  getTransactionReceipt: async ({ hash }: { hash: string }) => {
    const t = mined().find((x) => x.hash === hash);
    if (!t) throw new Error("not found");
    return { ...t, transactionHash: t.hash, blockNumber: block(t.at) };
  },
};
vi.mock("wagmi", () => ({ useAccount: () => ({ address: BUYER, chainId: 4663 }) }));
vi.mock("wagmi/actions", () => ({
  getAccount: () => ({ address: BUYER, chainId: 4663, connector: { id: "w" } }),
  getCapabilities: async () => ({}),
  getPublicClient: () => client,
  sendTransaction: async (_: unknown, c: { to: string; data?: string }) => {
    const what = c.to === DEP ? "deposit" : c.data?.startsWith("0x095ea7b3") ? "approve" : "fee";
    s.prompts.push(what);
    return s.wallet(s.prompts.length);
  },
  waitForTransactionReceipt: async (_: unknown, o: { hash: string }) => ({
    status: "success",
    transactionHash: o.hash,
  }),
  getTransactionReceipt: async () => {
    throw new Error("not found");
  },
}));
vi.mock("./wagmi", () => ({ wagmiConfig: {}, explorerFor: () => "" }));
vi.mock("../config", async (real) => {
  const c = await real<typeof import("../config")>();
  return { ...c, config: { ...c.config, feeSafe: SAFE } };
});
vi.mock("../kestrel/live/nav", () => ({
  Link: "a",
  useNavigate: () => (to: string) => s.went.push(to),
}));
vi.mock("./api", async (real) => ({
  ...(await real<object>()),
  api: {
    checkout: async () => {
      await s.slow();
      if (s.offline) throw new Error("The Kestrel API cannot be reached.");
      return { ...(s.server as object), status: s.status };
    },
    submitted: async (_: string, x: string[]) => void s.told.push(x),
  },
}));

const usdgCalls: ApiCall[] = [
  {
    to: USDG,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [DEP, AMOUNT] }),
    value: "0",
  },
  {
    to: DEP,
    data: encodeFunctionData({
      abi: depAbi,
      functionName: "depositErc20",
      args: [BUYER, USDG, AMOUNT, ID],
    }),
    value: "0",
  },
  {
    to: USDG,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [SAFE, FEE] }),
    value: "0",
  },
];
const ethCalls: ApiCall[] = [
  {
    to: DEP,
    data: encodeFunctionData({ abi: depAbi, functionName: "depositNative", args: [BUYER, ID] }),
    value: AMOUNT.toString(),
  },
  { to: SAFE, data: "0x", value: FEE.toString() },
];
const orderOf = (asset: "USDG" | "ETH") =>
  ({
    orderId: ORDER,
    status: "built",
    depositId: ID,
    pay: { asset, amount: (AMOUNT + FEE).toString(), decimals: 6 },
    fees: {
      cardMicros: "10000000",
      providerFeeMicros: "0",
      relayFeeMicros: "0",
      kestrelFeeMicros: "150000",
      totalMicros: "10150000",
      maxTotalMicros: "10150000",
    },
    calls: asset === "ETH" ? ethCalls : usdgCalls,
  }) as unknown as Checkout;

/** A deposit on chain. `payer` is who it names, `funder` whose money it was. */
function deposit(
  o: Partial<{
    hash: Hex;
    id: Hex;
    payer: Hex;
    funder: Hex;
    amount: bigint;
    status: string;
    at: number;
    eth: boolean;
  }> = {},
): Tx {
  const x = { hash: h(7), id: ID, payer: BUYER as Hex, amount: AMOUNT, status: "success", ...o };
  const funder = x.funder ?? x.payer;
  const log = (address: Hex, topics: unknown, data: Hex, logIndex: number): Log => ({
    address,
    topics: topics as Hex[],
    data,
    logIndex,
    transactionHash: x.hash,
  });
  const native = log(
    DEP,
    encodeEventTopics({ abi: depAbi, eventName: "RelayNativeDeposit" }),
    encodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }, { type: "bytes32" }],
      [x.payer, x.amount, x.id],
    ),
    1,
  );
  const erc20 = [
    log(
      USDG,
      encodeEventTopics({
        abi: erc20Abi,
        eventName: "Transfer",
        args: { from: funder, to: DEP },
      }),
      encodeAbiParameters([{ type: "uint256" }], [x.amount]),
      1,
    ),
    log(
      DEP,
      encodeEventTopics({ abi: depAbi, eventName: "RelayErc20Deposit" }),
      encodeAbiParameters(
        [{ type: "address" }, { type: "address" }, { type: "uint256" }, { type: "bytes32" }],
        [x.payer, USDG, x.amount, x.id],
      ),
      2,
    ),
  ];
  const at = x.at ?? Date.now();
  // a transaction that failed leaves no logs
  const logs = x.status !== "success" ? [] : x.eth ? [native] : erc20;
  return { hash: x.hash, from: funder, to: DEP, status: x.status, at, logs };
}

/** A USDG transfer of the fee to the fee Safe, on its own or in one transaction with the deposits of `also`. */
function feePaid(hash: Hex, also?: Tx): Tx {
  const log: Log = {
    address: USDG,
    topics: encodeEventTopics({
      abi: erc20Abi,
      eventName: "Transfer",
      args: { from: BUYER, to: SAFE },
    }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }], [FEE]),
    logIndex: 9,
    transactionHash: hash,
  };
  const at = Date.now();
  return { hash, from: BUYER, to: USDG, status: "success", at, logs: [...(also?.logs ?? []), log] };
}

const store = new Map<string, string>();
const never = () => new Promise<string>(() => undefined);
const pause = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  store.clear();
  Object.assign(s, { prompts: [], chain: [], ranges: [], told: [], went: [], pending: 0 });
  Object.assign(s, { offline: false, rpc: "up", status: "built", server: orderOf("USDG") });
  s.slow = async () => undefined;
  // the approval goes through, the deposit prompt stays open
  s.wallet = async (n) => (s.prompts[n - 1] === "deposit" ? never() : h(n));
  vi.stubGlobal("window", {
    location: { href: "http://x/", search: "", pathname: "/" },
    history: { replaceState: () => undefined },
    localStorage: {
      get length() {
        return store.size;
      },
      key: (n: number) => [...store.keys()][n] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type El = { type: unknown; props: Record<string, unknown> };
const flat = (x: unknown): El[] =>
  Array.isArray(x)
    ? x.flatMap(flat)
    : x && typeof x === "object" && "props" in x
      ? [x as El, ...flat((x as El).props.children)]
      : [];

async function tab() {
  vi.resetModules();
  vi.doMock("react", async (real) => (await import("./testHooks")).hooks(await real<object>()));
  const { mount } = await import("./testHooks");
  const journal = await import("./payJournal");
  const { decodeAndSend } = await import("./pay");
  const { proveDeposit } = await import("./payProof");
  const { UnfinishedBox, UnfinishedOrder } = await import("../kestrel/live/Unfinished");
  const read = () => journal.readEntry(ORDER) as PayEntry;
  const send = (unit: "USDG" | "ETH" = "USDG", kind: "order" | "load" = "order") =>
    decodeAndSend({
      pay: { id: ORDER, kind, ...(kind === "load" ? { card: "ord_card" } : {}) },
      account: BUYER,
      chainId: 4663,
      calls: unit === "ETH" ? ethCalls : usdgCalls,
      allowed: {
        buyer: BUYER,
        usdg: USDG,
        depositories: [DEP],
        feeSafe: SAFE,
        depositId: ID,
      },
      shownTotal: AMOUNT + FEE,
      unit,
      stillValid: () => true,
      onStep: () => undefined,
    });
  /** The box, drawn again with what the journal says now, as the page around it does. */
  const box = async (props: { onOrderPage?: boolean; card?: Checkout } = {}) => {
    const p = { entry: read(), ...props };
    const b = mount(UnfinishedOrder, p, pause);
    const settle = async () => {
      await b.settle();
      p.entry = read();
      await b.settle();
    };
    await settle();
    /** A button of the box: the test hooks do not draw a component inside another one. */
    const button = (label: string) => {
      const inner = b.all().find((e) => e.type === UnfinishedBox);
      if (!inner) throw new Error("there is no box");
      const drawn = UnfinishedBox(inner.props as unknown as Parameters<typeof UnfinishedBox>[0]);
      return flat(drawn).find((e) => e.type === "button" && e.props.children === label);
    };
    const press = async (label: string) => {
      const x = button(label);
      if (!x || x.props.disabled) throw new Error(`${label} cannot be pressed`);
      await b.act(x, "onClick");
      await settle();
    };
    return {
      settle,
      text: () => String(b.all().find((e) => e.type === UnfinishedBox)?.props.error ?? ""),
      check: () => press("Check status"),
      go: () => press("Continue this payment"),
      next: () => button("Continue this payment"),
    };
  };
  return {
    journal,
    send,
    box,
    read,
    prove: () => proveDeposit(ORDER, (s.server as Checkout).calls),
  };
}

/** The deposit prompt is open; five seconds later the page is refreshed. */
async function refreshed(unit: "USDG" | "ETH" = "USDG", kind: "order" | "load" = "order") {
  s.server = orderOf(unit);
  const first = await tab();
  const pending = first.send(unit, kind);
  pending.catch(() => undefined);
  await pause();
  expect(s.prompts.at(-1)).toBe("deposit");
  await vi.advanceTimersByTimeAsync(5_000);
  return { first, pending, now: await tab() };
}
const deposits = () => s.prompts.filter((p) => p === "deposit").length;

describe("the deposit was approved after the page was refreshed", () => {
  test("it is found on chain, told to the server, and only the fee is asked for", async () => {
    const { now } = await refreshed();
    const b = await now.box();
    expect(b.next()).toBeUndefined();
    s.chain = [deposit()];
    await b.check();
    expect(now.read().steps).toContainEqual({
      i: 1,
      state: "confirmed",
      hash: h(7),
      found: true,
    });
    expect(s.told).toEqual([[h(7)]]);
    expect(b.next()?.props.disabled).toBe(false);
    s.wallet = async (n) => h(n);
    await b.go();
    expect(s.prompts).toEqual(["approve", "deposit", "fee"]);
    expect(s.went).toEqual([`/order/${ORDER}?tx=${[h(1), h(7), h(3)].join("%2C")}`]);
  });

  test("the same for ETH, where the deposit is the first call", async () => {
    const { now } = await refreshed("ETH");
    s.chain = [deposit({ eth: true })];
    const b = await now.box();
    s.wallet = async (n) => h(n);
    await b.go();
    expect(s.prompts).toEqual(["deposit", "fee"]);
  });

  test("and for a load of a card", async () => {
    const { now } = await refreshed("USDG", "load");
    s.chain = [deposit()];
    expect(await now.prove()).toMatchObject({ kind: "load", card: "ord_card" });
    expect(now.journal.nextCall(now.read())).toBe(2);
  });

  test("found late: the search reaches back to the prompt", async () => {
    const { now } = await refreshed();
    s.chain = [deposit()];
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect((await now.box()).next()).toBeDefined();
  });

  test("the search never asks the RPC for more than it answers", async () => {
    const { now } = await refreshed();
    await vi.advanceTimersByTimeAsync(9 * 3_600_000);
    await now.prove();
    expect(s.ranges).toHaveLength(1);
    expect(Math.max(...s.ranges.map(Number))).toBeLessThanOrEqual(100_000);
  });
});

describe("no proof: the deposit is not asked for again and nothing is offered", () => {
  const cases: [string, () => void, ("USDG" | "ETH")?][] = [
    ["approval never given", () => undefined],
    ["the deposit reverted", () => (s.chain = [deposit({ status: "reverted" })])],
    ["a deposit of another order", () => (s.chain = [deposit({ id: h(5) })])],
    ["another wallet's deposit", () => (s.chain = [deposit({ payer: OTHER })])],
    ["a deposit someone else paid in this name", () => (s.chain = [deposit({ funder: OTHER })])],
    ["another amount", () => (s.chain = [deposit({ amount: AMOUNT - 1n })])],
    ["made before this payment was started", () => (s.chain = [deposit({ at: T0 - 60_000 })])],
    ["RPC down", () => Object.assign(s, { rpc: "down", chain: [deposit()] })],
    ["RPC behind", () => Object.assign(s, { rpc: "behind", chain: [deposit()] })],
    ["ETH: another order", () => (s.chain = [deposit({ eth: true, id: h(5) })]), "ETH"],
    ["ETH: another payer", () => (s.chain = [deposit({ eth: true, funder: OTHER })]), "ETH"],
    [
      "the server names other calls",
      () => {
        s.chain = [deposit()];
        s.server = { ...orderOf("USDG"), calls: usdgCalls.slice(0, 2) };
      },
    ],
  ];
  test.each(cases)("%s", async (_, set, unit = "USDG") => {
    const { now } = await refreshed(unit);
    const before = now.read();
    set();
    const b = await now.box();
    await b.check();
    await vi.advanceTimersByTimeAsync(3_600_000);
    await b.check();
    expect(now.read()).toEqual(before);
    expect(b.next()).toBeUndefined();
    await expect(now.send(unit)).rejects.toThrow("did not say");
    expect(deposits()).toBe(1);
    expect(s.told).toEqual([]);
  });

  test("a node that was down or behind is asked again, and then believed", async () => {
    const { now } = await refreshed();
    s.chain = [deposit()];
    s.rpc = "down";
    const b = await now.box();
    s.rpc = "behind";
    await b.check();
    expect(b.next()).toBeUndefined();
    s.rpc = "up";
    await b.check();
    expect(b.next()).toBeDefined();
  });
});

describe("another browser of the same wallet may have paid the rest", () => {
  /** The deposit was found and Continue is on offer, as the box last saw it. */
  async function offered(unit: "USDG" | "ETH" = "USDG") {
    const { now } = await refreshed(unit);
    s.chain = [deposit({ eth: unit === "ETH" })];
    const b = await now.box();
    expect(b.next()?.props.disabled).toBe(false);
    s.wallet = async (n) => h(n);
    return { now, b };
  }
  const fees = () => s.prompts.filter((p) => p === "fee").length;

  test("the server has it all by now: no fee, and on to the order", async () => {
    const { now, b } = await offered();
    s.status = "landed";
    await b.go();
    expect(fees()).toBe(0);
    expect(now.read()).toMatchObject({ settled: true });
    expect(s.went).toEqual([`/order/${ORDER}?tx=${h(7)}`]);
  });

  const maybe: [string, () => void, ("USDG" | "ETH")?][] = [
    ["the fee is on chain and the server is behind", () => s.chain.push(feePaid(h(4)))],
    ["it paid deposit and fee as one batch", () => (s.chain = [feePaid(h(7), deposit())])],
    ["a transaction of the wallet is on its way", () => (s.pending = 1)],
    ["RPC down", () => (s.rpc = "down")],
    ["RPC behind", () => (s.rpc = "behind")],
    ["the server cannot be read", () => (s.offline = true)],
    ["ETH: the wallet sent something since", () => s.chain.push(feePaid(h(4))), "ETH"],
    ["ETH: RPC down", () => (s.rpc = "down"), "ETH"],
  ];
  test.each(maybe)("%s: the fee is not asked for", async (_, set, unit) => {
    const { now, b } = await offered(unit);
    set();
    await b.go();
    expect(fees()).toBe(0);
    expect(b.text()).not.toBe("");
    expect(s.went).toEqual([]);
    expect(now.journal.nextCall(now.read())).not.toBeNull();
  });

  test("a failed look is no verdict: it is asked for once the chain can be read", async () => {
    const { b } = await offered();
    s.rpc = "down";
    await b.go();
    s.rpc = "up";
    await b.go();
    expect(fees()).toBe(1);
  });

  test("the fee of another payment is not taken for this one", async () => {
    const { now, b } = await offered();
    // one this browser paid on its own, one sent together with another deposit
    const seed = { ...now.read(), id: "ord_other" };
    now.journal.setStep(seed, { i: 2, state: "confirmed", hash: h(5) });
    s.chain.push(feePaid(h(5)), feePaid(h(6), deposit({ id: h(5), hash: h(6) })));
    await b.go();
    expect(fees()).toBe(1);
  });

  test("a deposit this browser heard of: the order is read again before Continue asks", async () => {
    s.wallet = async (n) => {
      if (s.prompts[n - 1] === "fee") throw Object.assign(new Error("no"), { code: 4001 });
      return h(n);
    };
    const first = await tab();
    await first.send().catch(() => undefined);
    expect(fees()).toBe(1);
    const b = await (await tab()).box();
    s.status = "landed";
    await b.go();
    expect(fees()).toBe(1);
    expect(s.went).toHaveLength(1);
  });
});

describe("the first tab is still open and hears the hash late", () => {
  async function late(hash: Hex) {
    let answer: (x: string) => void = () => undefined;
    const open = new Promise<string>((r) => (answer = r));
    s.wallet = async (n) => (s.prompts[n - 1] === "deposit" ? open : h(n));
    const t = await refreshed();
    s.chain = [deposit()];
    await t.now.prove();
    return { ...t, answer: () => answer(hash) };
  }

  test("the same transaction is not a second payment: the fee is asked for once", async () => {
    const t = await late(h(7));
    t.answer();
    expect((await t.pending).hashes).toEqual([h(1), h(7), h(3)]);
    await t.now.send();
    expect(s.prompts).toEqual(["approve", "deposit", "fee"]);
    expect(t.first.journal.allConfirmed(t.now.read())).toBe(true);
  });

  test("another transaction is one: both are kept and nothing more is asked for", async () => {
    const t = await late(h(8));
    t.answer();
    await t.pending.catch(() => undefined);
    expect(t.now.read()).toMatchObject({ mode: "unknown" });
    expect(t.now.read().steps.map((x) => x.hash)).toEqual(expect.arrayContaining([h(7), h(8)]));
    await expect(t.now.send()).rejects.toThrow();
    expect(deposits()).toBe(1);
    expect(s.prompts).not.toContain("fee");
  });

  test("the hash that came while the chain was searched stays", async () => {
    const { now } = await refreshed();
    s.chain = [deposit()];
    const e = now.read();
    const searching = now.prove();
    now.journal.setStep(e, { i: 1, state: "sent", hash: h(7) });
    await searching;
    expect(now.read().steps).toContainEqual({ i: 1, state: "sent", hash: h(7) });
  });
});

describe("the status check is still running when the server has seen the payment", () => {
  async function checking() {
    const { now } = await refreshed();
    let go: () => void = () => undefined;
    s.slow = () => new Promise<void>((r) => (go = r));
    const { mount, unmount } = await import("./testHooks");
    const { UnfinishedOrder } = await import("../kestrel/live/Unfinished");
    const b = mount(UnfinishedOrder, { entry: now.read() }, pause);
    await b.settle();
    s.status = "landed";
    return { now, unmount, answer: async () => (go(), await pause()) };
  }

  test("a box that has gone settles the payment and leaves the page alone", async () => {
    const t = await checking();
    t.unmount();
    await t.answer();
    expect(t.now.read()).toMatchObject({ settled: true });
    expect(s.went).toEqual([]);
  });

  test("the rest is paid from the box meanwhile: the way to the order keeps the hashes", async () => {
    const { now } = await refreshed();
    s.chain = [deposit()];
    const b = await now.box();
    let go: () => void = () => undefined;
    s.slow = () => new Promise<void>((r) => (go = r));
    await vi.advanceTimersByTimeAsync(20_000);
    s.slow = async () => undefined;
    s.wallet = async (n) => h(n);
    await b.go();
    s.status = "landed";
    go();
    await pause();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.prompts).toEqual(["approve", "deposit", "fee"]);
    expect(s.went).toEqual([`/order/${ORDER}?tx=${[h(1), h(7), h(3)].join("%2C")}`]);
  });

  test("the wallet's answer is lost meanwhile: the box still leads to the order, with the hashes", async () => {
    const { now } = await refreshed();
    s.chain = [deposit()];
    const b = await now.box();
    let go: () => void = () => undefined;
    s.slow = () => new Promise<void>((r) => (go = r));
    await vi.advanceTimersByTimeAsync(20_000);
    s.slow = async () => undefined;
    let lose: (e: Error) => void = () => undefined;
    s.wallet = () => new Promise<string>((_, no) => (lose = no));
    await b.go();
    expect(s.prompts.at(-1)).toBe("fee");
    s.status = "landed";
    go();
    await pause();
    // the box stays while its own prompt is open
    expect(now.read().settled).toBeUndefined();
    expect(s.went).toEqual([]);
    lose(new Error("connection lost"));
    await pause();
    expect(now.read()).toMatchObject({ settled: true });
    expect(s.went).toEqual([`/order/${ORDER}?tx=${h(7)}`]);
  });

  test("another tab settled it while the wallet's answer was lost: the same", async () => {
    const { now } = await refreshed();
    s.chain = [deposit()];
    const b = await now.box();
    let lose: (e: Error) => void = () => undefined;
    s.wallet = () => new Promise<string>((_, no) => (lose = no));
    await b.go();
    now.journal.settleEntry(ORDER);
    lose(new Error("connection lost"));
    await pause();
    expect(s.went).toEqual([`/order/${ORDER}?tx=${h(7)}`]);
  });

  test("once a paid order is being opened, the box of another payment does not lead away", async () => {
    const { now } = await refreshed();
    s.chain = [deposit()];
    const b = await now.box();
    s.wallet = async (n) => h(n);
    await b.go();
    expect(s.went).toHaveLength(1);
    s.status = "landed";
    now.journal.setStep({ ...now.read(), id: "ord_other" }, { i: 1, state: "prompted" });
    const { mount } = await import("./testHooks");
    const { UnfinishedOrder } = await import("../kestrel/live/Unfinished");
    const other = now.journal.readEntry("ord_other") as PayEntry;
    await mount(UnfinishedOrder, { entry: other }, pause).settle();
    expect(s.went).toHaveLength(1);
  });

  test("a box on screen leads to the order", async () => {
    const t = await checking();
    await t.answer();
    expect(s.went).toEqual([`/order/${ORDER}`]);
  });
});
