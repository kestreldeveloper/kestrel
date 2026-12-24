import { createElement, type ComponentType } from "react";
import * as devRuntime from "react/jsx-dev-runtime";
import * as runtime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Policy } from "./account";
import { ApiError } from "./api";
import { POLICY_LOADING, approvalRule, policyBody, readPolicy, type PolicyState } from "./policy";

// the workspace is rendered to markup; the props of its form are kept so that a submit can be run without a browser
type Submit = (e: unknown) => unknown;
const seen = vi.hoisted(() => ({ submit: null as null | ((e: unknown) => unknown) }));
const keepForm = (real: (...a: never[]) => unknown) =>
  ((type: unknown, props: { onSubmit?: Submit }, ...rest: unknown[]) => {
    if (type === "form" && props?.onSubmit) seen.submit = props.onSubmit;
    return (real as (...a: unknown[]) => unknown)(type, props, ...rest);
  }) as never;
vi.mock("react/jsx-dev-runtime", async (load) => {
  const m = await load<typeof devRuntime>();
  return { ...m, jsxDEV: keepForm(m.jsxDEV) };
});
vi.mock("react/jsx-runtime", async (load) => {
  const m = await load<typeof runtime>();
  return { ...m, jsx: keepForm(m.jsx), jsxs: keepForm(m.jsxs) };
});

const { ApprovalDetails, ApprovalsScreen, LiveOverview, SettingsScreen } =
  (await import("../kestrel/live/Workspace.jsx")) as unknown as Record<
    string,
    ComponentType<Record<string, unknown>>
  >;
const { orgApi } = await import("./account");

const saved: Policy = {
  maxPerCardUsd: "250.00",
  budgetPeriod: "month",
  budgetUsd: "5000.00",
  approvalThreshold: 2,
  approvalAboveUsd: "500.00",
  allowedProducts: ["visa_online"],
  allowedRegions: ["US", "CA"],
  memoRequired: true,
  costCenterRequired: false,
  version: 7,
  updatedAt: "2026-12-01T00:00:00.000Z",
};
const ready: PolicyState = { status: "ready", policy: saved };
const none: PolicyState = { status: "none", policy: null };
const failed: PolicyState = {
  status: "error",
  policy: null,
  error: new ApiError("The API is not answering.", 503),
};
const read = (e: unknown) => readPolicy(() => Promise.reject(e));
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  seen.submit = null;
});

describe("reading the policy", () => {
  it("takes only the API's own 404 as no policy", async () => {
    expect(
      await read(new ApiError("This organization has no policy yet.", 404, "NOT_FOUND")),
    ).toEqual(none);
    for (const e of [
      new ApiError("Not found", 404),
      new ApiError("Down", 503, "UPSTREAM"),
      new ApiError("Not a member", 403, "FORBIDDEN"),
      new ApiError("Sign in again", 401, "UNAUTHORIZED"),
      new TypeError("Failed to fetch"),
    ])
      expect(await read(e)).toEqual({ status: "error", policy: null, error: e });
    expect((await readPolicy(async () => null)).status).toBe("error");
    expect(await readPolicy(async () => saved)).toEqual(ready);
  });
});

describe("the body of a save", () => {
  const edits = {
    maxPerCardUsd: "300",
    budgetPeriod: null,
    budgetUsd: null,
    approvalThreshold: 0,
    approvalAboveUsd: null,
    memoRequired: false,
    costCenterRequired: false,
  };
  it("keeps the products and regions and names the version it was made from", () => {
    expect(policyBody(ready, edits)).toEqual({
      ...edits,
      allowedProducts: ["visa_online"],
      allowedRegions: ["US", "CA"],
      expectedVersion: 7,
    });
    expect(policyBody({ status: "ready", policy: { ...saved, version: 0 } }, edits)).toMatchObject({
      expectedVersion: 0,
    });
    expect(policyBody(none, edits)).toMatchObject({ allowedProducts: null, expectedVersion: null });
  });
  it("is never built from a policy that was not read", () => {
    expect(() => policyBody(failed, edits)).toThrow(/not loaded/);
    expect(() => policyBody(POLICY_LOADING, edits)).toThrow(/not loaded/);
  });
});

describe("the workspace", () => {
  const settings = (policy: PolicyState, more = {}) =>
    renderToStaticMarkup(
      createElement(SettingsScreen, { orgId: "org_1", owner: true, policy, ...more }),
    );
  const approvals = (policy: PolicyState) =>
    text(
      renderToStaticMarkup(
        createElement(ApprovalsScreen, { orgId: "org_1", role: "owner", policy, searchStr: "" }),
      ),
    );
  const overview = (policy: PolicyState) =>
    text(renderToStaticMarkup(createElement(LiveOverview, { cards: [], pending: [], policy })));

  it("offers no form while the policy is unknown, and a retry when the read failed", () => {
    expect(settings(failed)).not.toContain("<form");
    expect(settings(failed)).not.toContain("Save policy");
    expect(text(settings(failed))).toContain("The API is not answering.");
    expect(settings(failed)).toContain("Try again");
    expect(settings(POLICY_LOADING)).not.toContain("<form");
    expect(settings(none)).toContain("<form");
  });

  it("shows the limits it has, the allowed products and regions included", () => {
    const t = text(settings(ready));
    expect(t).toContain("Allowed card products Visa, US online card (4746)");
    expect(t).toContain("Allowed card regions US, CA");
    expect(settings(ready)).toContain('value="250.00"');
    expect(text(settings(none))).toContain("Allowed card products Any product");
  });

  it("sends the hidden limits and the version with a save", async () => {
    const setPolicy = vi.spyOn(orgApi, "setPolicy").mockResolvedValue(saved);
    const confirm = vi.fn(async (_purpose: string, _target: null, body: object) => body);
    settings(ready, { confirm, setNotice: vi.fn(), reload: vi.fn() });
    const form: Record<string, string> = { cap: "300", approvers: "2", above: "500.00" };
    vi.stubGlobal(
      "FormData",
      class {
        get = (k: string) => form[k] ?? null;
      },
    );
    seen.submit?.({ preventDefault: () => undefined, currentTarget: null });
    await vi.waitFor(() => expect(setPolicy).toHaveBeenCalledOnce());
    expect(setPolicy.mock.calls[0]?.[1]).toMatchObject({
      maxPerCardUsd: "300",
      allowedProducts: ["visa_online"],
      allowedRegions: ["US", "CA"],
      expectedVersion: 7,
    });
  });

  it("claims nothing about approvals or the budget when the policy is unknown", () => {
    for (const state of [failed, POLICY_LOADING]) {
      expect(approvals(state)).not.toMatch(/No approvals are required/);
      expect(overview(state)).not.toMatch(/No budget is set/);
    }
    expect(approvals(failed)).toContain("could not be read");
    expect(approvals(failed)).toContain("Try again");
    expect(approvals(none)).toContain("The API refuses every order until an owner sets one.");
    expect(approvals(ready)).toContain(
      "$500.00 Orders and batches above this amount need 2 approvals.",
    );
  });

  it("states the approval rule as the API applies it", () => {
    const rule = (p: Partial<Policy>) =>
      approvalRule({ status: "ready", policy: { ...saved, ...p } });
    expect(rule({ approvalThreshold: 1, approvalAboveUsd: null })).toBe(
      "Every order and batch needs 1 approval.",
    );
    expect(rule({ approvalThreshold: 0 })).toBe("No approvals are required by the current policy.");
  });

  it("shows the wallet that will pay on each approval request", () => {
    const buyer = "0x00000000000000000000000000000000000000a1";
    const req = {
      approvalRequestId: "apr_1",
      kind: "order",
      status: "pending",
      approvals: [],
      threshold: 1,
      totalMicros: "10040000",
      expiresAt: "2026-12-30T00:00:00.000Z",
      summary: { buyer, productId: "visa_online" },
    };
    const card = (r: object) =>
      text(renderToStaticMarkup(createElement(ApprovalDetails, { req: { ...req, ...r } })));
    expect(card({})).toContain(`Paying wallet: ${buyer}`);
    // a batch is approved by its file and total; the wallet is named only when it is paid
    expect(card({ kind: "batch", summary: { rows: 3 } })).toContain(
      "Paying wallet: chosen when the batch is paid",
    );
  });
});

describe("what an order cost in Cards, Ledger and Export", () => {
  it("counts the load payments, and copes with an API that does not send them", async () => {
    const { asCard, ledgerRow } = (await import("../kestrel/live/Workspace.jsx")) as unknown as {
      asCard: (o: object) => { total: number };
      ledgerRow: (c: object) => { totalPaidUsd: string };
    };
    const order = {
      orderId: "ord_1",
      status: "fulfilled",
      productId: "visa_online",
      amountMicros: "50000000",
      totalMicros: "10790000",
      payWith: "USDG",
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const paid = asCard({ ...order, loadPaidMicros: "50140000" });
    expect(paid.total).toBeCloseTo(60.93, 6);
    expect(ledgerRow(paid).totalPaidUsd).toBe("60.93");
    expect(ledgerRow(asCard(order)).totalPaidUsd).toBe("10.79");
    // nothing was paid for these: the total they carry is only quoted
    for (const status of ["quoted", "built", "expired"])
      expect(ledgerRow(asCard({ ...order, status })).totalPaidUsd).toBe("0.00");
    expect(ledgerRow(asCard({ ...order, status: "review" })).totalPaidUsd).toBe("10.79");
  });
});
