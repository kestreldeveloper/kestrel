import { beforeEach, describe, expect, test, vi } from "vitest";
import type { BatchStatus, BatchView, RowView } from "./bulk";
import { mount } from "./testHooks";

const BUYER = "0x1111111111111111111111111111111111111111";
const SAFE = "0x2222222222222222222222222222222222222222";
const s = vi.hoisted(() => ({
  removed: [] as string[],
  settled: [] as string[],
  status: "failed",
  orderStatus: "expired",
  gets: 0,
  proved: [] as unknown[],
}));
const entry = {
  id: "bat_1",
  kind: "bulk",
  chainId: 4663,
  account: BUYER,
  mode: "single",
  digest: "d",
  kinds: ["approve", "deposit", "fee"],
  steps: [
    { i: 0, state: "confirmed" },
    { i: 1, state: "confirmed" },
  ],
  at: 1,
};
vi.mock("react", async (real) => (await import("./testHooks")).hooks(await real()));
vi.mock("wagmi", () => ({
  useAccount: () => ({ address: BUYER, chainId: 4663, isConnected: true }),
}));
vi.mock("wagmi/actions", () => ({}));
vi.mock("./wagmi", () => ({ wagmiConfig: {}, explorerFor: () => "" }));
vi.mock("../config", async (real) => {
  const c = await real<typeof import("../config")>();
  return { ...c, config: { ...c.config, feeSafe: SAFE } };
});
vi.mock("./unfinished", async (real) => ({
  ...(await real<object>()),
  useStartedPayments: () => (s.removed.length + s.settled.length > 0 ? [] : [entry]),
}));
vi.mock("./payJournal", async (real) => ({
  ...(await real<object>()),
  removeEntry: (id: string) => s.removed.push(id),
  settleEntry: (id: string) => s.settled.push(id),
}));
vi.mock("./payProof", () => ({
  proveDeposit: async (...a: unknown[]) => void s.proved.push(a),
}));
vi.mock("./bulk", async (real) => ({
  ...(await real<object>()),
  verifyBulk: () => ({ lines: [], totalOut: 0n }),
  bulkLineLabels: () => [],
  bulkApi: {
    list: async () => ({ batches: [] }),
    // payTxHash as the API answers it: nothing writes batches.pay_tx_hash
    get: async () => {
      s.gets += 1;
      return {
        batch: { batchId: "bat_1", status: s.status, rows: 1, ok: 0, failed: 0, payTxHash: null },
        rows: [{ row: 1, status: "", orderStatus: s.orderStatus }],
        payment: { batchId: "bat_1", rows: [], calls: [] },
      };
    },
  },
}));
const bulk = await import("./bulk");
const { describeUnfinished } = await import("./unfinished");
const { Bulk } = await import("../kestrel/live/Bulk");

beforeEach(() => {
  s.removed = [];
  s.settled = [];
  s.gets = 0;
  s.proved = [];
});

/** The page came up while the batch was still waiting for its payment, and is opened when it is `status`. */
async function opened(status: BatchStatus, orderStatus: string) {
  s.status = "awaiting_payment";
  s.orderStatus = "built";
  const props = { org: { orgId: "org_1", token: "t" }, canBuy: true };
  const p = mount(Bulk, props, () => new Promise((r) => setTimeout(r, 2)));
  await p.settle();
  expect(s.settled).toEqual([]);
  s.status = status;
  s.orderStatus = orderStatus;
  await p.act(p.button("Open it"), "onClick");
  const box = p.all().find((e) => e.props.entry);
  type Seen = Parameters<typeof describeUnfinished>[1];
  const canContinue =
    !!box && describeUnfinished(entry as never, (box.props.seen ?? null) as Seen).canContinue;
  return { ...p, box, canContinue };
}

describe("a batch payment that was started", () => {
  test.each([
    ["completed", "fulfilled"],
    ["partial", "fulfilled"],
    ["failed", "refunded"],
    ["paid", "landed"],
    ["awaiting_payment", "review"],
  ] as const)(
    "%s with a %s order: the payment was seen, so its record is settled",
    async (b, o) => {
      const p = await opened(b, o);
      expect(p.canContinue).toBe(false);
      expect(s.settled).toEqual(["bat_1"]);
      expect(s.removed).toEqual([]);
      expect(p.button("Sign and pay")).toBeUndefined();
    },
  );

  test("the server has the payment when the page comes up: settled with nobody opening it", async () => {
    s.status = "paid";
    s.orderStatus = "landed";
    const props = { org: { orgId: "org_1", token: "t" }, canBuy: true };
    const p = mount(Bulk, props, () => new Promise((r) => setTimeout(r, 2)));
    await p.settle();
    expect(s.settled).toEqual(["bat_1"]);
    expect(s.removed).toEqual([]);
    p.unmount();
  });

  test("a batch that closed unpaid is not continued, and can be put away", async () => {
    const p = await opened("failed", "expired");
    expect(p.canContinue).toBe(false);
    expect(s.removed).toEqual([]);
    expect(p.box?.props.text).toContain("contact support with this batch id");
    (p.box?.props.aside as { onClick: () => void }).onClick();
    expect(s.settled).toEqual(["bat_1"]);
    expect(s.removed).toEqual([]);
  });

  test("a batch still waiting for its payment can be continued", async () => {
    const p = await opened("awaiting_payment", "built");
    expect(p.canContinue).toBe(true);
    expect(s.removed).toEqual([]);
  });

  test("checking it looks for the deposit on chain, unless the batch has closed", async () => {
    for (const [status, order, calls] of [
      ["awaiting_payment", "built", [["bat_1", []]]],
      ["failed", "expired", []],
    ] as const) {
      s.proved = [];
      const p = await opened(status, order);
      await p.act(p.box, "onCheck");
      expect(s.proved).toEqual(calls);
    }
  });

  test("a paid batch is still followed after its record is settled", async () => {
    vi.useFakeTimers();
    try {
      s.status = "awaiting_payment";
      s.orderStatus = "built";
      const props = { org: { orgId: "org_1", token: "t" }, canBuy: true };
      const p = mount(Bulk, props, () => vi.advanceTimersByTimeAsync(0));
      await p.settle();
      s.status = "delivering";
      s.orderStatus = "bridged";
      await p.act(p.button("Open it"), "onClick");
      const before = s.gets;
      await vi.advanceTimersByTimeAsync(5_100);
      expect(s.gets).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

test("batchSeen: before any order there is nothing to have seen", () => {
  const b = (status: BatchStatus) => ({ status }) as BatchView;
  const r = (...o: (string | null)[]) => o.map((orderStatus) => ({ orderStatus }) as RowView);
  expect(bulk.batchSeen(b("building"), r(null))).toBe("open");
  expect(bulk.batchSeen(b("awaiting_payment"), r("built", "built"))).toBe("open");
  expect(bulk.batchSeen(b("awaiting_payment"), r("built", "expired"))).toBe("open");
  expect(bulk.batchSeen(b("awaiting_payment"), r("expired", "expired", null))).toBe("closed");
  expect(bulk.batchSeen(b("awaiting_payment"), r("built", "landed"))).toBe("seen");
});
