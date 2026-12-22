// The spend policy as the workspace reads and saves it. An organization with no policy is the API's own 404
// (NOT_FOUND, app/src/modules/orgs/routes.ts) and nothing else: a read that failed any other way says nothing about
// the limits, so it is never shown as "no limits" and nothing can be saved over it.
import type { Policy, PolicyInput } from "./account";
import { ApiError } from "./api";

export type PolicyState =
  | { status: "loading"; policy: null }
  | { status: "ready"; policy: Policy }
  | { status: "none"; policy: null }
  | { status: "error"; policy: null; error: Error };

export const POLICY_LOADING: PolicyState = { status: "loading", policy: null };

export async function readPolicy(read: () => Promise<Policy | null>): Promise<PolicyState> {
  try {
    const policy = await read();
    if (!policy) throw new Error("The spend policy could not be read.");
    return { status: "ready", policy };
  } catch (e) {
    if (e instanceof ApiError && e.status === 404 && e.code === "NOT_FOUND")
      return { status: "none", policy: null };
    return {
      status: "error",
      policy: null,
      error: e instanceof Error ? e : new Error("The spend policy could not be read."),
    };
  }
}

/** What the form edits; the rest of the policy is carried over as it was read. */
export type PolicyEdits = Omit<PolicyInput, "allowedProducts" | "allowedRegions">;

/**
 * The body of a save. The API replaces the whole policy, so what the form does not edit goes back unchanged, with the
 * version the edits were made from: the API refuses the save when the policy has changed since.
 */
export function policyBody(
  state: PolicyState,
  edits: PolicyEdits,
): PolicyInput & { expectedVersion?: number | null } {
  if (state.status !== "ready" && state.status !== "none")
    throw new Error("The current policy is not loaded, so it cannot be changed.");
  const { policy } = state;
  return {
    ...edits,
    allowedProducts: policy?.allowedProducts ?? null,
    allowedRegions: policy?.allowedRegions ?? null,
    expectedVersion: policy ? policy.version : null,
  };
}

/** The approval rule in words, as the API applies it (evaluatePolicy in app/src/modules/orgs/policy.ts). */
export function approvalRule(state: PolicyState): string {
  if (state.status === "loading") return "Reading the policy.";
  if (state.status === "error")
    return "The policy could not be read, so the approval rule is not known here. The API still applies it to every order.";
  if (state.status === "none")
    return "No policy is set. The API refuses every order until an owner sets one.";
  const { approvalThreshold: n, approvalAboveUsd: above } = state.policy;
  if (!n) return "No approvals are required by the current policy.";
  const need = `${n} approval${n === 1 ? "" : "s"}`;
  return above
    ? `Orders and batches above this amount need ${need}.`
    : `Every order and batch needs ${need}.`;
}
