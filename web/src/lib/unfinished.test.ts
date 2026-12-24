import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import type { Checkout } from "./api";
import type { PayEntry, PayStep } from "./payJournal";

const wallet = vi.hoisted(() => ({ address: "", connector: { id: "" } }));
vi.mock("wagmi/actions", () => ({ getAccount: () => wallet }));
vi.mock("./wagmi", () => ({ wagmiConfig: {}, explorerFor: () => "https://explorer.test" }));

const { blocking, describeUnfinished, orderSeen } = await import("./unfinished");
const { UnfinishedBox } = await import("../kestrel/live/Unfinished");

const h = `0x${"ab".repeat(32)}` as const;
const entry = (steps: PayStep[], over: Partial<PayEntry> = {}): PayEntry => ({
  id: "ord_1",
  kind: "order",
  chainId: 4663,
  account: "0x1111111111111111111111111111111111111111",
  mode: "single",
  digest: "0x1",
  kinds: ["approve", "deposit", "fee"],
  steps,
  at: 1,
  ...over,
});
const done = (i: number): PayStep => ({ i, state: "confirmed", hash: h });
const order = (status: string, progress?: string) =>
  ({
    status,
    ...(progress ? { progress: { status: progress, leg: "card", supportId: null } } : {}),
  }) as Checkout;

describe("what is offered for a payment that was started", () => {
  test("the fee is missing: continue it", () => {
    const e = entry([done(0), done(1)]);
    expect(describeUnfinished(e, "open")).toMatchObject({ canContinue: true });
    expect(blocking([e])).toBe(e);
  });
  test("sent and not on chain yet, or no answer from the wallet: only a status check", () => {
    const waiting = describeUnfinished(entry([done(0), { i: 1, state: "sent", hash: h }]), "open");
    expect(waiting.canContinue).toBe(false);
    expect(waiting.text).toContain("Still waiting");
    const asked = describeUnfinished(entry([done(0), { i: 1, state: "prompted" }]), "open");
    expect(asked.canContinue).toBe(false);
    expect(asked.text).toContain("Check your wallet and the order before paying again");
  });
  test("a batch only its own wallet can be asked about: says to connect that wallet", () => {
    const steps: PayStep[] = [{ i: 0, state: "sent", batchId: "b" }];
    const e = entry(steps, { mode: "batch", kinds: ["batch"], connector: "one" });
    const { connector: _, ...old } = e;
    const says = (x: PayEntry, address: string, id: string) => {
      Object.assign(wallet, { address, connector: { id } });
      return describeUnfinished(x, "open").text.includes("Connect the wallet that sent");
    };
    const other = "0x2222222222222222222222222222222222222222";
    expect(says(e, e.account, "one")).toBe(false);
    expect(says(e, e.account, "two")).toBe(true);
    expect(says(e, other, "one")).toBe(true);
    expect(says(old, other, "one")).toBe(true);
    expect(says(old, old.account, "one")).toBe(false);
    expect(says(entry([{ i: 1, state: "sent", hash: h }]), other, "one")).toBe(false);
  });
  test("an order that closed or was already seen is never continued", () => {
    const e = entry([done(0), done(1)]);
    expect(describeUnfinished(e, "closed").canContinue).toBe(false);
    expect(describeUnfinished(e, "seen").canContinue).toBe(false);
  });
  test("on chain, but not matched by the server yet: it still holds up another one", () => {
    const e = entry([done(0), done(1), done(2)]);
    expect(blocking([e])).toBe(e);
    expect(describeUnfinished(e, "open").text).toContain("being matched to the order");
    // no order waits for a top-up from another chain
    expect(blocking([{ ...e, kind: "topup" }])).toBeUndefined();
  });
  test("the quote is gone and the payment is still looked for: never continued, never said to have closed", () => {
    const part = describeUnfinished(entry([done(0), done(1)]), "waiting");
    expect(part.canContinue).toBe(false);
    expect(part.text).toContain("can no longer be paid from here");
    const all = describeUnfinished(entry([done(0), done(1), done(2)]), "waiting");
    expect(all.canContinue).toBe(false);
    expect(all.text).toContain("being matched to the order. Do not pay again");
    const sent = describeUnfinished(entry([{ i: 0, state: "sent", hash: h }]), "waiting");
    expect(sent.text).toContain("Still waiting");
  });
  test("on chain for an order that is gone: it is not said that nothing was paid", () => {
    const e = entry([done(0), done(1), done(2)]);
    const { text, canContinue } = describeUnfinished(e, "closed");
    expect(canContinue).toBe(false);
    expect(text).toContain("is on chain");
    expect(text).not.toContain("no complete payment was seen");
  });
  test("a settled payment, or one set aside, does not hold up another one", () => {
    expect(blocking([entry([done(0), done(1), done(2)], { settled: true })])).toBeUndefined();
    expect(blocking([entry([done(0), done(1)], { aside: true })])).toBeUndefined();
  });
  test("the worker's word on the order comes before the quote's copy", () => {
    expect(orderSeen(order("built", "landed"))).toBe("seen");
    expect(orderSeen(order("built", "review"))).toBe("seen");
    expect(orderSeen(order("built", "built"))).toBe("open");
    expect(orderSeen(order("expired"))).toBe("closed");
    expect(orderSeen("gone")).toBe("closed");
    // the server keeps the order and not its quote: it still looks for the payment, and what it has seen still counts
    expect(orderSeen({ ...order("built", "built"), quoteExpired: true })).toBe("waiting");
    expect(orderSeen({ ...order("expired", "expired"), quoteExpired: true })).toBe("closed");
    expect(orderSeen({ ...order("issued", "issued"), quoteExpired: true })).toBe("seen");
    expect(orderSeen(null)).toBeNull();
  });
});

describe("the box on the page", () => {
  const html = (e: PayEntry) =>
    renderToStaticMarkup(
      createElement(UnfinishedBox, {
        entry: e,
        seen: "open",
        title: "A payment is not finished",
        busy: "",
        onCheck: () => undefined,
        onContinue: () => undefined,
      }),
    );
  test("offers a status check, and to continue only what was not sent", () => {
    expect(html(entry([done(0), done(1)]))).toContain("Continue this payment");
    const asked = html(entry([done(0), { i: 1, state: "prompted" }]));
    expect(asked).toContain("Check status");
    expect(asked).not.toContain("Continue this payment");
    expect(asked).not.toMatch(/Pay and sign|Nothing was sent/);
  });
});
