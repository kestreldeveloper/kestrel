import { encodeFunctionData, erc20Abi, type Hex, pad, parseAbi } from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ApiCall } from "./api";

// The wallet and the chain, as wagmi shows them to the site. `prompts` is every time the wallet was asked for money or
// an approval: paying twice is two prompts for the same call after the first one was sent.
const w = vi.hoisted(() => ({
  address: "0x1111111111111111111111111111111111111111",
  connector: "wallet.one",
  atomic: false,
  prompts: [] as string[],
  send: (async () => {
    throw new Error("not set");
  }) as (n: number) => Promise<unknown>,
  receipt: (async () => ({ status: "success" })) as (hash: string) => Promise<unknown>,
  onChain: (async () => {
    throw new Error("not found");
  }) as (hash: string) => Promise<unknown>,
  batch: (async () => ({ status: "success", statusCode: 200, receipts: [] })) as (
    id: string,
  ) => Promise<unknown>,
  replaced: undefined as unknown,
  /** Runs while the prompt is open. */
  during: (() => undefined) as () => void,
}));
/** Tells a wait that is already running that its transaction was replaced, one per wait. */
const lateReplace = vi.hoisted(() => [] as ((r: unknown) => void)[]);
vi.mock("wagmi/actions", () => ({
  getAccount: () => ({ chainId: 8453, address: w.address, connector: { id: w.connector } }),
  getCapabilities: async () => ({ atomic: { status: w.atomic ? "supported" : "unsupported" } }),
  sendTransaction: async (_: unknown, c: { to: string }) => {
    w.prompts.push(c.to.toLowerCase());
    w.during();
    return w.send(w.prompts.length);
  },
  sendCalls: async () => {
    w.prompts.push("batch");
    w.during();
    return w.send(w.prompts.length);
  },
  signTypedData: async () => "0x",
  waitForTransactionReceipt: async (
    _: unknown,
    o: { hash: string; onReplaced?: (r: unknown) => void },
  ) => {
    if (w.replaced) o.onReplaced?.(w.replaced);
    if (o.onReplaced) lateReplace.push(o.onReplaced);
    return w.receipt(o.hash);
  },
  getTransactionReceipt: async (_: unknown, o: { hash: string }) => w.onChain(o.hash),
  waitForCallsStatus: async (_: unknown, o: { id: string }) => w.batch(o.id),
  getCallsStatus: async (_: unknown, o: { id: string }) => w.batch(o.id),
}));
vi.mock("./wagmi", () => ({ wagmiConfig: {} }));
/** What the API says of the order when it is read again before the wallet is asked. */
const server = vi.hoisted(() => ({ checkout: (async () => ({})) as () => Promise<unknown> }));
vi.mock("./api", async (real) => ({
  ...(await real<typeof import("./api")>()),
  api: { checkout: () => server.checkout() },
}));

const BUYER = "0x1111111111111111111111111111111111111111";
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const DEP = "0x4cd00e387622c35bddb9b4c962c136462338bc31";
const SAFE = "0x2222222222222222222222222222222222222222";
const ID = pad("0x0ab1", { size: 32 });
const h = (n: number) => pad(`0x0${n}`, { size: 32 });
const depAbi = parseAbi([
  "function depositErc20(address depositor, address token, uint256 amount, bytes32 id)",
]);
const callsOf = (token: string): ApiCall[] => [
  {
    to: token as Hex,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [DEP, 10_000_000n] }),
    value: "0",
  },
  {
    to: DEP,
    data: encodeFunctionData({
      abi: depAbi,
      functionName: "depositErc20",
      args: [BUYER, token as Hex, 10_000_000n, ID],
    }),
    value: "0",
  },
];
const calls: ApiCall[] = [
  ...callsOf(USDG),
  {
    to: USDG,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [SAFE, 150_000n] }),
    value: "0",
  },
];
const ORDER = "ord_" + "a".repeat(32);

type Win = { localStorage: unknown; location: { href: string; search: string }; history: unknown };
const storage = (): Storage => {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (n: number) => [...m.keys()][n] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
  } as Storage;
};
let win: Win;
function openTab(localStorage: Storage | "blocked") {
  const location = { href: "https://site.test/checkout", search: "", pathname: "/checkout" };
  win = {
    location,
    history: {
      state: null,
      replaceState: (_s: unknown, _t: string, u: URL) => {
        location.href = u.href;
        location.search = u.search;
      },
    },
  } as unknown as Win;
  Object.defineProperty(win, "localStorage", {
    get: () => {
      if (localStorage === "blocked") throw new Error("SecurityError");
      return localStorage;
    },
  });
  vi.stubGlobal("window", win);
}
/** A page load: every module starts again, only the storage and the address survive. */
async function load() {
  vi.resetModules();
  const pay = await import("./pay");
  const journal = await import("./payJournal");
  const send = await import("./paySend");
  const bulk = await import("./bulk");
  const reported: string[][] = [];
  const order = (over: Record<string, unknown> = {}) =>
    pay.decodeAndSend({
      pay: { id: ORDER, kind: "order" },
      account: BUYER,
      chainId: 4663,
      calls,
      allowed: { buyer: BUYER, usdg: USDG, depositories: [DEP], feeSafe: SAFE, depositId: ID },
      shownTotal: 10_150_000n,
      unit: "USDG",
      stillValid: () => true,
      onStep: () => undefined,
      onHashes: (x) => reported.push(x),
      ...over,
    });
  /** The payment failed: the text the page shows for it. */
  const fails = async (p: Promise<unknown>) =>
    p.then(
      () => {
        throw new Error("the payment went through");
      },
      (e: unknown) => pay.walletError(e),
    );
  return { pay, journal, send, bulk, order, fails, reported };
}

const declined = Object.assign(new Error("User rejected the request."), { code: 4001 });
const timeout = (name: string) => Object.assign(new Error("Timed out while waiting."), { name });
/** The wallet sends everything; the nth prompt gets hash n. */
const sends = async (n: number) => (w.atomic ? { id: `batch-${n}` } : h(n));

beforeEach(() => {
  w.address = BUYER;
  w.connector = "wallet.one";
  w.atomic = false;
  w.prompts = [];
  w.send = sends;
  w.receipt = async (hash) => ({ status: "success", transactionHash: hash });
  w.onChain = async () => {
    throw new Error("not found");
  };
  w.batch = async () => ({
    status: "success",
    statusCode: 200,
    receipts: [{ status: "success", transactionHash: h(9) }],
  });
  w.replaced = undefined;
  w.during = () => undefined;
  server.checkout = async () => ({ status: "built" });
  openTab(storage());
});
afterEach(() => vi.unstubAllGlobals());

describe("a batch", () => {
  test("a timeout is still waiting, and asking again only waits for the same batch", async () => {
    w.atomic = true;
    w.batch = async () => {
      throw timeout("WaitForCallsStatusTimeoutError");
    };
    const t = await load();
    const text = await t.fails(t.order());
    expect(text).toContain("Still waiting");
    expect(text).toContain("Do not pay again");
    await t.fails(t.order());
    expect(w.prompts).toEqual(["batch"]);
    // the last signer signs: the same payment finishes
    w.batch = async (id) => ({
      status: "success",
      statusCode: 200,
      receipts: id === "batch-1" ? [{ status: "success", transactionHash: h(9) }] : [],
    });
    expect((await t.order()).hashes).toEqual([h(9)]);
    expect(w.prompts).toEqual(["batch"]);
    expect(t.reported).toEqual([[h(9)]]);
  });

  test("a batch that went through in part is never asked for again", async () => {
    w.atomic = true;
    w.batch = async () => ({ status: "failure", statusCode: 600, receipts: [] });
    const t = await load();
    expect(await t.fails(t.order())).toContain("Check your wallet and the order");
    await t.fails(t.order());
    expect(w.prompts).toEqual(["batch"]);
  });

  test("a batch that reverted completely may be tried again", async () => {
    w.atomic = true;
    w.batch = async () => ({ status: "failure", statusCode: 500, receipts: [] });
    const t = await load();
    expect(await t.fails(t.order())).toContain("No payment was sent. You can try again.");
    w.batch = async () => ({ status: "success", statusCode: 200, receipts: [] });
    await t.order();
    expect(w.prompts).toEqual(["batch", "batch"]);
  });

  test("started as a batch, it is not sent one by one when the wallet stops offering batches", async () => {
    w.atomic = true;
    w.batch = async () => {
      throw timeout("WaitForCallsStatusTimeoutError");
    };
    const t = await load();
    await t.fails(t.order());
    w.atomic = false;
    await t.fails(t.order());
    expect(w.prompts).toEqual(["batch"]);
  });
});

describe("asking a wallet about a batch it did not send", () => {
  const unknownBatch = async () => ({ status: "failure", statusCode: 400, receipts: [] });
  /** A batch that left the wallet and is not on chain yet, on a page loaded again. */
  async function sentBatch() {
    w.atomic = true;
    w.batch = async () => {
      throw timeout("WaitForCallsStatusTimeoutError");
    };
    const t = await load();
    await t.fails(t.order());
    w.batch = unknownBatch;
    return load();
  }
  const sent = { steps: [{ i: 0, state: "sent", batchId: "batch-1" }] };

  test("another account or another wallet cannot erase the payment", async () => {
    const t = await sentBatch();
    w.address = SAFE;
    expect(await t.send.refreshPayment(ORDER)).toMatchObject(sent);
    w.address = BUYER;
    w.connector = "wallet.two";
    expect(await t.send.refreshPayment(ORDER)).toMatchObject(sent);
    expect(await t.fails(t.order())).toContain("Still waiting");
    expect(t.journal.readEntry(ORDER)).toMatchObject(sent);
    expect(w.prompts).toEqual(["batch"]);
  });

  test("the wallet that sent it is believed", async () => {
    const t = await sentBatch();
    expect(await t.send.refreshPayment(ORDER)).toBeNull();
  });

  test("a record from before the wallet was kept still loads, and is kept", async () => {
    const t = await sentBatch();
    const { connector: _, ...old } = t.journal.readEntry(ORDER) ?? {};
    window.localStorage.setItem(`kestrel.pay.${ORDER}`, JSON.stringify(old));
    const after = await load();
    expect(await after.send.refreshPayment(ORDER)).toMatchObject({ mode: "batch", ...sent });
  });
});

describe("one by one", () => {
  test("declining the fee after the deposit: the truth is told and only the fee is asked for", async () => {
    w.send = async (n) => {
      if (n === 3) throw declined;
      return h(n);
    };
    const t = await load();
    const text = await t.fails(t.order());
    expect(text).toContain("Part of this payment was already sent");
    expect(text).not.toContain("Nothing was sent");
    // the deposit is reported as soon as it is known, before the fee is asked for
    expect(t.reported).toEqual([[h(2)]]);
    w.send = async (n) => h(n);
    const again = await load();
    const res = await again.order({ stillValid: () => false });
    expect(w.prompts).toEqual([USDG, DEP, USDG, USDG]);
    expect(res.hashes).toEqual([h(1), h(2), h(4)]);
    expect(again.reported.at(-1)).toEqual([h(2), h(4)]);
  });

  test("a receipt that cannot be read is still waiting, and the deposit is not sent again", async () => {
    w.receipt = async (hash) => {
      if (hash === h(2)) throw new Error("fetch failed");
      return { status: "success", transactionHash: hash };
    };
    const t = await load();
    expect(await t.fails(t.order())).toContain("Still waiting");
    await t.fails(t.order());
    expect(w.prompts).toEqual([USDG, DEP]);
  });

  test("a deposit that reverted on chain may be sent again", async () => {
    // wagmi throws the revert reason instead of returning the receipt
    w.receipt = async (hash) => {
      if (hash === h(2)) throw new Error("execution reverted");
      return { status: "success", transactionHash: hash };
    };
    w.onChain = async (hash) => ({ status: "reverted", transactionHash: hash });
    const t = await load();
    expect(await t.fails(t.order())).toContain("failed on chain");
    await t.order();
    expect(w.prompts).toEqual([USDG, DEP, DEP, USDG]);
  });

  test("a sped-up deposit goes on under its new hash; a cancelled one may be sent again", async () => {
    const t = await load();
    w.receipt = async (hash) => {
      w.replaced = hash === h(2) ? { reason: "repriced", transaction: { hash: h(7) } } : undefined;
      return { status: "success", transactionHash: hash };
    };
    w.during = () => {
      w.replaced =
        w.prompts.length === 2 ? { reason: "repriced", transaction: { hash: h(7) } } : undefined;
    };
    expect((await t.order()).hashes[1]).toBe(h(7));

    t.journal.removeEntry(ORDER);
    w.prompts = [];
    w.during = () => {
      w.replaced =
        w.prompts.length === 2 ? { reason: "cancelled", transaction: { hash: h(8) } } : undefined;
    };
    w.receipt = async (hash) => ({ status: "success", transactionHash: hash });
    expect(await t.fails(t.order())).toContain("cancelled the transaction");
    await t.order();
    expect(w.prompts).toEqual([USDG, DEP, DEP, USDG]);
  });

  test("a clean rejection before anything was sent may be tried again", async () => {
    w.send = async () => {
      throw declined;
    };
    const t = await load();
    expect(await t.fails(t.order())).toBe(
      "You declined the request in your wallet. No payment was sent. You can try again.",
    );
    expect(t.journal.listEntries()).toEqual([]);
    w.send = sends;
    w.prompts = [];
    expect((await t.order()).hashes).toEqual([h(1), h(2), h(3)]);
  });

  test("an error that is not a rejection is not called one", async () => {
    w.send = async (n) => {
      if (n === 2) throw new Error("transaction rejected by the node: connection closed");
      return h(n);
    };
    const t = await load();
    const text = await t.fails(t.order());
    expect(text).toContain("did not say whether the payment was sent");
    await t.fails(t.order());
    expect(w.prompts).toEqual([USDG, DEP]);
  });
});

describe("the deposit is put to the wallet once, whatever went wrong after it", () => {
  const fee = calls.length;
  test.each([
    ["the fee was declined", async (n: number) => (n === fee ? Promise.reject(declined) : h(n)), 0],
    ["its receipt could not be read", sends, 2],
    [
      "the wallet lost its connection",
      async (n: number) => (w.prompts.at(-1) === DEP ? Promise.reject(new Error("closed")) : h(n)),
      0,
    ],
  ])("%s, then the page is refreshed and the buyer pays again", async (_, send, unreadable) => {
    w.send = send;
    w.receipt = async (hash) => {
      if (unreadable && hash === h(unreadable)) throw new Error("fetch failed");
      return { status: "success", transactionHash: hash };
    };
    await (await load()).order().catch(() => undefined);
    await (await load()).order().catch(() => undefined);
    expect(w.prompts.filter((p) => p === DEP)).toHaveLength(1);
  });
});

describe("a refresh", () => {
  test("while the prompt for the deposit is open: check the wallet, never a silent new prompt", async () => {
    let open!: () => void;
    const opened = new Promise<void>((r) => (open = r));
    w.send = (n) => (n === 2 ? (open(), new Promise(() => undefined)) : sends(n));
    const t = await load();
    void t.order();
    await opened;

    const after = await load();
    const [e] = after.journal.listEntries();
    expect(e).toMatchObject({ id: ORDER, account: BUYER, chainId: 4663 });
    expect(after.journal.moneyMayHaveMoved(e!)).toBe(true);
    expect(after.journal.nextCall(e!)).toBeNull();
    expect(await after.fails(after.order())).toContain(
      "Check your wallet and the order before paying again",
    );
    expect(w.prompts).toEqual([USDG, DEP]);
  });

  test("while waiting for the deposit: it goes on with the fee", async () => {
    w.receipt = async (hash) => {
      if (hash === h(2)) throw timeout("WaitForTransactionReceiptTimeoutError");
      return { status: "success", transactionHash: hash };
    };
    const t = await load();
    await t.fails(t.order());
    const after = await load();
    w.onChain = async (hash) => ({ status: "success", transactionHash: hash });
    const e = await after.send.refreshPayment(ORDER);
    expect(after.journal.nextCall(e!)).toBe(2);
    w.receipt = async (hash) => ({ status: "success", transactionHash: hash });
    await after.order();
    expect(w.prompts).toEqual([USDG, DEP, USDG]);
  });

  test("a second tab does not ask for the same call", async () => {
    let second: Promise<string> | undefined;
    const t = await load();
    w.during = () => {
      if (w.prompts.length === 2 && !second) second = t.fails(t.order());
    };
    await t.order();
    expect(await second).toContain("Check your wallet");
    expect(w.prompts).toEqual([USDG, DEP, USDG]);
  });

  test("another wallet or other calls cannot go on with a payment that was started", async () => {
    w.send = async (n) => {
      if (n === 3) throw declined;
      return h(n);
    };
    const t = await load();
    await t.fails(t.order());
    const other = "0x3333333333333333333333333333333333333333";
    const theirs = calls.map((c, i) =>
      i === 1
        ? {
            ...c,
            data: encodeFunctionData({
              abi: depAbi,
              functionName: "depositErc20",
              args: [other, USDG, 10_000_000n, ID],
            }),
          }
        : c,
    );
    const text = await t.fails(
      t.order({
        account: other,
        calls: theirs,
        allowed: { buyer: other, usdg: USDG, depositories: [DEP], feeSafe: SAFE, depositId: ID },
      }),
    );
    expect(text).toContain(`started from the wallet ${BUYER}`);
    expect(w.prompts).toHaveLength(3);
  });
});

describe("two tabs on one order: what the other tab sent is never forgotten", () => {
  const settled = () => new Promise((r) => setTimeout(r, 0));
  /** A promise and what ends it. */
  const later = () => {
    let yes!: (x: unknown) => void;
    let no!: (x: unknown) => void;
    const p = new Promise((a, b) => ((yes = a), (no = b)));
    return { p, yes, no };
  };
  const stillOpen = async () => {
    throw timeout("WaitForCallsStatusTimeoutError");
  };

  /** Tab 1 pays one by one and its approve prompt is open; tab 2 sends the whole payment as a batch. */
  async function approveOpenWhileBatchSent() {
    const approve = later();
    w.send = (n) => (n === 1 ? approve.p : sends(n));
    const one = await load();
    const first = one.fails(one.order());
    await settled();
    w.atomic = true;
    w.batch = stillOpen;
    const two = await load();
    expect(await two.fails(two.order())).toContain("Still waiting");
    expect(w.prompts).toEqual([USDG, "batch"]);
    return { approve, first, two };
  }
  const batch = { mode: "batch", steps: [{ i: 0, state: "sent", batchId: "batch-2" }] };

  test("an approve prompt answered after the other tab sent a batch: no deposit is asked for", async () => {
    const { approve, first, two } = await approveOpenWhileBatchSent();
    approve.yes(h(1));
    expect(await first).toContain("Check your wallet");
    expect(two.journal.readEntry(ORDER)).toMatchObject(batch);
    expect(w.prompts).toEqual([USDG, "batch"]);
  });

  test("the same prompt declined: the batch is still there", async () => {
    const { approve, first, two } = await approveOpenWhileBatchSent();
    approve.no(declined);
    await first;
    expect(two.journal.readEntry(ORDER)).toMatchObject(batch);
    await two.fails(two.order());
    expect(w.prompts).toEqual([USDG, "batch"]);
  });

  test("the same prompt declined while the batch prompt is still open", async () => {
    const approve = later();
    w.send = (n) => (n === 1 ? approve.p : new Promise(() => undefined));
    const one = await load();
    const first = one.fails(one.order());
    await settled();
    w.atomic = true;
    const two = await load();
    void two.order();
    await settled();
    expect(w.prompts).toEqual([USDG, "batch"]);
    approve.no(declined);
    await first;
    const three = await load();
    await three.fails(three.order());
    expect(w.prompts).toEqual([USDG, "batch"]);
  });

  test("the order closed on a payment sent while it was read again: its box stays", async () => {
    w.atomic = true;
    w.batch = stillOpen;
    const read = later();
    server.checkout = () => read.p as never;
    const one = await load();
    const first = one.fails(one.order());
    await settled();
    server.checkout = async () => ({ status: "built" });
    const two = await load();
    await two.fails(two.order());
    read.yes({ status: "expired" });
    expect(await first).toContain("already has a payment or has closed");
    expect(two.journal.readEntry(ORDER)?.settled).toBeUndefined();
    expect(w.prompts).toEqual(["batch"]);
  });

  /** Deposit h(2) fails; one tab pays again with h(3), then the other tab hears of h(2). */
  test.each([
    ["its wait", "reverted"],
    ["its wait", "cancelled"],
    ["its wait", "replaced"],
    ["its wait", "repriced"],
    ["its status check", "reverted"],
    ["its status check", "success"],
  ])("%s ends late on the first deposit (%s): the second one stays", async (how, end) => {
    w.receipt = async (hash) => {
      if (hash === h(2)) throw new Error("slow");
      return { status: "success", transactionHash: hash };
    };
    const one = await load();
    await one.fails(one.order());
    expect(w.prompts).toEqual([USDG, DEP]);

    const answer = later();
    const two = await load();
    if (how === "its wait") w.receipt = () => answer.p;
    else w.onChain = () => answer.p;
    const late = how === "its wait" ? two.fails(two.order()) : two.send.refreshPayment(ORDER);
    await settled();
    const tellReplaced = lateReplace.at(-1);

    const reverted = async (hash: string) => ({ status: "reverted", transactionHash: hash });
    w.onChain = reverted;
    expect(await one.send.refreshPayment(ORDER)).toMatchObject({ steps: [{ i: 0 }] });
    w.receipt = async (hash) => {
      if (hash === h(3)) throw new Error("slow");
      return { status: "success", transactionHash: hash };
    };
    w.onChain = async () => {
      throw new Error("not found");
    };
    expect(await one.fails(one.order())).toContain("Still waiting");
    expect(w.prompts).toEqual([USDG, DEP, DEP]);

    if (how === "its wait" && end !== "reverted")
      tellReplaced?.({ reason: end, transaction: { hash: h(8) } });
    answer.yes({ status: end === "success" ? end : "reverted", transactionHash: h(2) });
    await late;
    expect(one.journal.readEntry(ORDER)?.steps).toContainEqual({ i: 1, state: "sent", hash: h(3) });
    await two.fails(two.order());
    await one.fails(one.order());
    expect(w.prompts).toEqual([USDG, DEP, DEP]);
  });

  test("a batch called failed late does not erase the batch sent after it", async () => {
    w.atomic = true;
    w.batch = stillOpen;
    const one = await load();
    await one.fails(one.order());
    const answer = later();
    w.batch = () => answer.p;
    const two = await load();
    const late = two.send.refreshPayment(ORDER);
    await settled();
    const failed = { status: "failure", statusCode: 500, receipts: [] };
    w.batch = async () => failed;
    expect(await one.send.refreshPayment(ORDER)).toBeNull();
    w.batch = stillOpen;
    await one.fails(one.order());
    answer.yes(failed);
    await late;
    expect(one.journal.readEntry(ORDER)).toMatchObject(batch);
    await two.fails(two.order());
    expect(w.prompts).toEqual(["batch", "batch"]);
  });

  test.each([true, false])(
    "the record was wiped and both tabs sent (batch: %s): both payments are kept, nothing more is asked",
    async (atomic) => {
      const deposit = later();
      w.send = (n) => (n === 2 ? deposit.p : sends(n));
      const one = await load();
      const first = one.fails(one.order());
      await settled();
      expect(w.prompts).toEqual([USDG, DEP]);
      window.localStorage.clear();
      w.atomic = atomic;
      w.batch = stillOpen;
      w.receipt = async (hash) => {
        if (hash === h(4)) throw new Error("slow");
        return { status: "success", transactionHash: hash };
      };
      const two = await load();
      expect(await two.fails(two.order())).toContain("Still waiting");
      const asked = w.prompts.length;
      deposit.yes(h(2));
      await first;
      const e = two.journal.readEntry(ORDER)!;
      expect(e.mode).toBe("unknown");
      expect(e.steps).toContainEqual(expect.objectContaining({ state: "sent", hash: h(2) }));
      expect(e.steps).toContainEqual(
        expect.objectContaining(atomic ? { batchId: "batch-3" } : { hash: h(4) }),
      );
      await two.fails(two.order());
      await one.fails(one.order());
      expect(w.prompts).toHaveLength(asked);
    },
  );
});

describe("storage", () => {
  test("blocked: the payment works, and a refresh still knows one was started", async () => {
    openTab("blocked");
    w.send = async (n) => {
      if (n === 3) throw declined;
      return h(n);
    };
    const t = await load();
    await t.fails(t.order());
    // in the same tab it goes on from the fee
    w.send = async (n) => {
      if (n === 4) throw new Error("socket closed");
      return h(n);
    };
    await t.fails(t.order());
    expect(w.prompts).toEqual([USDG, DEP, USDG, USDG]);
    expect(win.location.search).toBe(`?paying=${ORDER}`);

    const after = await load();
    expect(after.journal.listEntries().map((e) => [e.id, e.mode])).toEqual([[ORDER, "unknown"]]);
    expect(await after.fails(after.order())).toContain("Check your wallet");
    expect(w.prompts).toHaveLength(4);
  });

  test("full half way: the older stored step is not taken for the truth", async () => {
    const s = storage();
    openTab(s);
    const set = s.setItem;
    w.during = () => {
      // from the deposit prompt on, nothing more fits
      if (w.prompts.length === 1)
        s.setItem = () => {
          throw new Error("QuotaExceededError");
        };
    };
    w.send = async (n) => {
      if (n === 3) throw new Error("socket closed");
      return h(n);
    };
    const t = await load();
    await t.fails(t.order());
    const after = await load();
    await after.fails(after.order());
    expect(w.prompts).toEqual([USDG, DEP, USDG]);
    s.setItem = set;
  });

  test("an entry holds ids, addresses and hashes, and nothing personal", async () => {
    const s = storage();
    openTab(s);
    const t = await load();
    await t.order();
    const e = JSON.parse(s.getItem(`kestrel.pay.${ORDER}`) ?? "{}") as Record<string, unknown>;
    expect(Object.keys(e).sort()).toEqual(
      [
        "account",
        "at",
        "chainId",
        "connector",
        "digest",
        "id",
        "kind",
        "kinds",
        "mode",
        "steps",
      ].sort(),
    );
    expect(s.length).toBe(1);
  });
});

describe("the other payments", () => {
  const BATCH = "bat_" + "b".repeat(32);
  const payment = () => ({
    batchId: BATCH,
    payer: BUYER,
    lockedUntil: Date.now() + 60_000,
    calls,
    total: "10150000",
    fee: "150000",
    cardMicros: "10000000",
    rows: [
      {
        row: 1,
        orderId: "ord_1",
        productId: "visa_online",
        amountMicros: "10000000",
        depositId: ID,
        amountIn: "10000000",
        kestrelFeeMicros: "150000",
        providerFeeMicros: "0",
      },
    ],
  });
  const bulkOpts = (atomic: boolean) => ({
    account: BUYER as Hex,
    chainId: 4663,
    payment: payment(),
    allowed: { buyer: BUYER, usdg: USDG, depositories: [DEP], feeSafe: SAFE },
    atomic,
    onStep: () => undefined,
  });

  test("bulk: a timeout, then asking again, is one batch", async () => {
    w.atomic = true;
    w.batch = async () => {
      throw timeout("WaitForCallsStatusTimeoutError");
    };
    const t = await load();
    expect(await t.fails(t.bulk.sendBulk(bulkOpts(true)))).toContain("Still waiting");
    const after = await load();
    await after.fails(after.bulk.sendBulk(bulkOpts(true)));
    expect(w.prompts).toEqual(["batch"]);
  });

  test("bulk: one row paid one by one goes on with the fee", async () => {
    w.send = async (n) => {
      if (n === 3) throw declined;
      return h(n);
    };
    const t = await load();
    expect(await t.fails(t.bulk.sendBulk(bulkOpts(false)))).toContain("already sent");
    w.send = async (n) => h(n);
    expect(await t.bulk.sendBulk(bulkOpts(false))).toEqual({ txHash: h(2), feeTxHash: h(4) });
    expect(w.prompts).toEqual([USDG, DEP, USDG, USDG]);
  });

  test("a top-up from another chain is not sent twice", async () => {
    const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
    const topup = {
      pay: { id: "top_" + "c".repeat(32), kind: "topup" },
      chainId: 8453,
      calls: callsOf(USDC).map((c) => ({ ...c, chainId: 8453 })),
      allowed: { buyer: BUYER, usdg: USDC, depositories: [DEP], feeSafe: "", depositId: ID },
      shownTotal: 10_000_000n,
      topupFrom: 8453,
    };
    w.receipt = async (hash) => {
      if (hash === h(2)) throw new Error("fetch failed");
      return { status: "success", transactionHash: hash };
    };
    const t = await load();
    await t.fails(t.order(topup));
    const after = await load();
    await after.fails(after.order(topup));
    expect(w.prompts).toEqual([USDC, DEP]);
  });

  test("no fee Safe address: the wallet is never asked", async () => {
    const t = await load();
    const allowed = { buyer: BUYER, usdg: USDG, depositories: [DEP], feeSafe: "", depositId: ID };
    // the card payment of a two-step card carries no fee line, so the decode alone lets it pass
    const text = await t.fails(
      t.order({ calls: calls.slice(0, 2), shownTotal: 10_000_000n, allowed }),
    );
    expect(text).toContain("no fee Safe address");
    expect(w.prompts).toEqual([]);
  });
});
