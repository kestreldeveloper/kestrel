import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { getAddress } from "viem";
import { createSiweMessage } from "viem/siwe";
import { getAccount, signMessage } from "wagmi/actions";
import { config } from "../config";
import { ApiError } from "./api";
import { wagmiConfig } from "./wagmi";

// The signed-in workspace: passkey or wallet sign-in, organizations, members, policy, approvals, API keys, webhooks
// and the audit log. The site runs on another origin than the API, so it asks for a bearer session token (kss_...)
// and keeps it in this tab's sessionStorage; it never sees an org API key (kst_...) after the reveal-once dialog.

export type Role = "owner" | "approver" | "buyer" | "viewer";
export type Principal = { kind: "passkey" | "wallet"; id: string };
export type Membership = { orgId: string; memberId: string; role: Role };
export type SessionInfo = {
  signedIn: boolean;
  principal: Principal | null;
  memberships: Membership[];
};

export type OrgView = {
  orgId: string;
  name: string;
  accountAddress: string | null;
  accountKind: string | null;
  tier?: string;
  createdAt: string;
  you: { memberId: string; role: Role };
};
export type Member = {
  memberId: string;
  role: Role;
  label: string;
  status: "active" | "invited";
  credentials: { kind: "passkey" | "wallet"; id: string }[];
  addedAt: string;
};
export type Policy = {
  maxPerCardUsd: string | null;
  budgetPeriod: "day" | "week" | "month" | null;
  budgetUsd: string | null;
  approvalThreshold: number;
  approvalAboveUsd: string | null;
  allowedProducts: string[] | null;
  allowedRegions: string[] | null;
  memoRequired: boolean;
  costCenterRequired: boolean;
  version?: number;
  updatedAt?: string;
};
export type PolicyInput = Omit<Policy, "version" | "updatedAt">;
export type OrgOrder = {
  orderId: string;
  status: string;
  productId: string;
  amountMicros: string;
  /** The card order's own payment. */
  totalMicros: string;
  /** What its load payments took so far. An older API does not send it. */
  loadPaidMicros?: string;
  payWith: string;
  memberId: string | null;
  memo: string | null;
  costCenter: string | null;
  approvalRequestId: string | null;
  createdAt: string;
};
export type AuditEvent = {
  id: string;
  action: string;
  actorMemberId: string | null;
  actor: unknown;
  targetMemberId: string | null;
  proof: string | null;
  detail: Record<string, unknown> | null;
  at: string;
};
export const API_SCOPES = [
  "orders:read",
  "orders:write",
  "batches:write",
  "webhooks:write",
  "ledger:read",
] as const;
export type ApiScope = (typeof API_SCOPES)[number];
export type ApiKey = {
  keyId: string;
  name: string;
  prefix: string;
  scopes: ApiScope[];
  rateLimitPerMin: number;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};
export const WEBHOOK_EVENTS = [
  "card.delivered",
  "card.activated",
  "card.failed",
  "batch.completed",
  "order.paid",
  "order.review",
] as const;
export type Webhook = {
  webhookId: string;
  url: string;
  events: string[];
  active: boolean;
  disabledReason: string | null;
  disabledAt: string | null;
  consecutiveFailures: number;
  createdAt: string;
  secretRotatedAt: string | null;
};
export type ApprovalRequest = {
  approvalRequestId: string;
  kind: string;
  status: string;
  threshold: number;
  approvals: { memberId: string; kind: string; at: string }[];
  subjectHash: string;
  totalMicros: string;
  summary: Record<string, unknown>;
  requestedBy: string;
  challenge: string;
  walletMessage: string;
  orderId: string | null;
  expiresAt: string;
};
export type OpenApproval = {
  approvalRequestId: string;
  kind: string;
  status: string;
  approvals: number;
  threshold: number;
  totalMicros: string;
};
export type Proposal =
  | { decision: "allow"; subjectHash: string }
  | {
      decision: "needs_approval";
      approvalRequestId: string;
      subjectHash: string;
      threshold: number;
      approvers: number;
      expiresAt: string;
    };

type Started = { token?: string; expiresAt: string };
type SignedIn = Started & { principal: Principal; memberships: Membership[] };
export type Credential =
  | { kind: "passkey"; registration: unknown }
  | { kind: "wallet"; message: string; signature: `0x${string}` };

export type StepUpPurpose =
  | "add-passkey"
  | "remove-credential"
  | "create-api-key"
  | "add-member"
  | "set-role"
  | "set-policy"
  | "remove-member"
  | "revoke-api-key"
  | "manage-webhook";

// ---------- the session token ----------

const TOKEN_KEY = "kestrel.session";
const ORG_KEY = "kestrel.org";

type Stored = { token: string; expiresAt: string };

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

export function sessionToken(): string | null {
  const raw = storage()?.getItem(TOKEN_KEY);
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as Stored;
    if (!/^kss_[A-Za-z0-9_-]{43}$/.test(s.token) || Date.parse(s.expiresAt) <= Date.now()) {
      storage()?.removeItem(TOKEN_KEY);
      return null;
    }
    return s.token;
  } catch {
    storage()?.removeItem(TOKEN_KEY);
    return null;
  }
}

function keepSession(s: Started): void {
  if (!s.token) throw new ApiError("The API did not return a session.", 500);
  storage()?.setItem(TOKEN_KEY, JSON.stringify({ token: s.token, expiresAt: s.expiresAt }));
}

export function forgetSession(): void {
  storage()?.removeItem(TOKEN_KEY);
  storage()?.removeItem(ORG_KEY);
}

export function chosenOrg(): string | null {
  const v = storage()?.getItem(ORG_KEY) ?? null;
  return v && /^org_[0-9a-f]{32}$/.test(v) ? v : null;
}
export function chooseOrg(orgId: string | null): void {
  if (orgId) storage()?.setItem(ORG_KEY, orgId);
  else storage()?.removeItem(ORG_KEY);
}

// ---------- requests ----------

type Init = { method?: "GET" | "POST"; body?: unknown; csv?: string; text?: boolean };

export async function authed<T>(path: string, init: Init = {}): Promise<T> {
  const token = sessionToken();
  const headers: Record<string, string> = { accept: init.text ? "text/csv" : "application/json" };
  if (token) headers["authorization"] = `Bearer ${token}`;
  let body: string | undefined;
  if (init.csv !== undefined) {
    headers["content-type"] = "text/csv";
    body = init.csv;
  } else if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  let res: Response;
  try {
    res = await fetch(`${config.apiUrl}${path}`, {
      method: init.method ?? (body === undefined ? "GET" : "POST"),
      headers,
      body,
      credentials: "omit",
    });
  } catch {
    throw new ApiError(
      "The Kestrel API cannot be reached. Check your connection and try again.",
      0,
      "OFFLINE",
    );
  }
  if (init.text && res.ok) return (await res.text()) as T;
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    const err = (json as { error?: { code?: string; message?: string } } | null)?.error;
    if (res.status === 401) forgetSession();
    throw new ApiError(err?.message ?? `Request failed (${res.status}).`, res.status, err?.code);
  }
  return json as T;
}

const org = (orgId: string, rest = "") => `/v1/orgs/${encodeURIComponent(orgId)}${rest}`;

// ---------- wallet messages ----------

export function connectedWallet(): `0x${string}` | null {
  const a = getAccount(wagmiConfig);
  return a.address ?? null;
}

/** A sign-in style message (EIP-4361) for this site, signed by the connected wallet. */
export async function signWalletMessage(w: {
  nonce: string;
  statement: string;
  chainId: number;
}): Promise<{ message: string; signature: `0x${string}` }> {
  const address = connectedWallet();
  if (!address) throw new ApiError("Connect your wallet first.", 400, "NO_WALLET");
  const message = createSiweMessage({
    address: getAddress(address),
    chainId: w.chainId,
    domain: window.location.host,
    uri: window.location.origin,
    nonce: w.nonce,
    statement: w.statement,
    version: "1",
    issuedAt: new Date(),
  });
  const signature = await signMessage(wagmiConfig, { account: address, message });
  return { message, signature };
}

async function walletProof(purpose: "sign-in" | "create-org" | "accept-invite") {
  const n = await authed<{ nonce: string; statement: string; chainId: number }>(
    "/v1/auth/wallet/nonce",
    { body: { purpose } },
  );
  return signWalletMessage(n);
}

/** A new passkey for this site (create an organization, accept an invite). */
async function newPasskey(label: string): Promise<unknown> {
  const optionsJSON = await authed<Parameters<typeof startRegistration>[0]["optionsJSON"]>(
    "/v1/auth/passkey/register-options",
    { body: { label: label.slice(0, 64) } },
  );
  return startRegistration({ optionsJSON });
}

export async function makeCredential(
  kind: "passkey" | "wallet",
  label: string,
  purpose: "create-org" | "accept-invite",
): Promise<Credential> {
  if (kind === "passkey") return { kind: "passkey", registration: await newPasskey(label) };
  return { kind: "wallet", ...(await walletProof(purpose)) };
}

// ---------- sign-in ----------

export const auth = {
  session: () => authed<SessionInfo>("/v1/auth/session"),
  async passkey(): Promise<SignedIn> {
    const optionsJSON = await authed<Parameters<typeof startAuthentication>[0]["optionsJSON"]>(
      "/v1/auth/passkey/login-options",
      { body: {} },
    );
    const assertion = await startAuthentication({ optionsJSON });
    const s = await authed<SignedIn>("/v1/auth/passkey/login", {
      body: { assertion, bearer: true },
    });
    keepSession(s);
    return s;
  },
  async wallet(): Promise<SignedIn> {
    const proof = await walletProof("sign-in");
    const s = await authed<SignedIn>("/v1/auth/wallet/login", { body: { ...proof, bearer: true } });
    keepSession(s);
    return s;
  },
  async logout(): Promise<void> {
    try {
      await authed("/v1/auth/logout", { body: {} });
    } finally {
      forgetSession();
    }
  },
  async revokeAll(): Promise<void> {
    try {
      await authed("/v1/auth/sessions/revoke-all", { body: {} });
    } finally {
      forgetSession();
    }
  },
  async createOrg(name: string, credential: Credential) {
    const r = await authed<{
      org: { orgId: string; name: string };
      memberId: string;
      role: Role;
      session: Started;
    }>("/v1/orgs", { body: { name, credential, bearer: true } });
    keepSession(r.session);
    chooseOrg(r.org.orgId);
    return r;
  },
  async acceptInvite(code: string, credential: Credential) {
    const r = await authed<{ orgId: string; memberId: string; role: Role; session: Started }>(
      "/v1/invites/accept",
      { body: { code: code.trim(), credential, bearer: true } },
    );
    keepSession(r.session);
    if (r.orgId) chooseOrg(r.orgId);
    return r;
  },
};

// ---------- step-up (owner actions) ----------

/**
 * Confirms one owner action with the member's own passkey or wallet: asks for options bound to the purpose, the
 * target and the exact body, signs, and returns the body with `stepUp` attached.
 */
export async function withStepUp<B extends Record<string, unknown>>(
  principal: Principal | null,
  purpose: StepUpPurpose,
  orgId: string,
  target: string | null,
  body: B,
): Promise<B & { stepUp: unknown }> {
  const o = await authed<{
    publicKey: Parameters<typeof startAuthentication>[0]["optionsJSON"] | null;
    wallet: { nonce: string; statement: string; chainId: number } | null;
  }>("/v1/auth/step-up/options", { body: { purpose, orgId, target, body } });
  const preferWallet = principal?.kind === "wallet";
  if (o.publicKey && (!preferWallet || !o.wallet)) {
    const assertion = await startAuthentication({ optionsJSON: o.publicKey });
    return { ...body, stepUp: { assertion } };
  }
  if (o.wallet) return { ...body, stepUp: await signWalletMessage(o.wallet) };
  throw new ApiError(
    "This membership has no passkey or wallet to confirm with.",
    403,
    "NO_CREDENTIAL",
  );
}

// ---------- the organization ----------

export const orgApi = {
  get: (id: string) => authed<OrgView>(org(id)),
  members: (id: string) => authed<{ members: Member[] }>(org(id, "/members")),
  addMember: (id: string, body: Record<string, unknown>) =>
    authed<{
      memberId: string;
      role: Role;
      status: string;
      inviteCode?: string;
      inviteExpiresAt?: string;
    }>(org(id, "/members"), { body }),
  setRole: (id: string, memberId: string, body: Record<string, unknown>) =>
    authed<unknown>(org(id, `/members/${encodeURIComponent(memberId)}/role`), { body }),
  removeMember: (id: string, memberId: string, body: Record<string, unknown>) =>
    authed<unknown>(org(id, `/members/${encodeURIComponent(memberId)}/remove`), { body }),
  audit: (id: string, limit = 50) =>
    authed<{ events: AuditEvent[] }>(org(id, `/audit?limit=${limit}`)),
  policy: (id: string) => authed<Policy | null>(org(id, "/policy")),
  setPolicy: (id: string, body: Record<string, unknown>) =>
    authed<Policy>(org(id, "/policy"), { body }),
  orders: (id: string, limit = 100) =>
    authed<{ orders: OrgOrder[] }>(org(id, `/orders?limit=${limit}`)),
  /** The org checkout: the same quote as /v1/checkout/quote, with memo, cost center and an approval request. */
  quote: (id: string, body: Record<string, unknown>) =>
    authed<import("./api").Checkout>(org(id, "/checkout/quote"), { body }),
  propose: (id: string, body: Record<string, unknown>) =>
    authed<Proposal>(org(id, "/approvals"), { body }),
  openApprovals: (id: string) => authed<{ approvals: OpenApproval[] }>(org(id, "/approvals")),
  approval: (id: string, rid: string) =>
    authed<ApprovalRequest>(org(id, `/approvals/${encodeURIComponent(rid)}`)),
  async approve(id: string, rid: string, request: ApprovalRequest, how: "passkey" | "wallet") {
    if (how === "passkey") {
      const optionsJSON = await authed<Parameters<typeof startAuthentication>[0]["optionsJSON"]>(
        org(id, `/approvals/${encodeURIComponent(rid)}/options`),
        { body: {} },
      );
      const assertion = await startAuthentication({ optionsJSON });
      return authed<Record<string, unknown>>(
        org(id, `/approvals/${encodeURIComponent(rid)}/approve`),
        {
          body: { assertion },
        },
      );
    }
    const account = connectedWallet();
    if (!account) throw new ApiError("Connect your wallet first.", 400, "NO_WALLET");
    const signature = await signMessage(wagmiConfig, { account, message: request.walletMessage });
    return authed<Record<string, unknown>>(
      org(id, `/approvals/${encodeURIComponent(rid)}/approve`),
      {
        body: { signature },
      },
    );
  },
  apiKeys: (id: string) => authed<{ keys: ApiKey[] }>(org(id, "/api-keys")),
  createKey: (id: string, body: Record<string, unknown>) =>
    authed<ApiKey & { key: string; notice: string }>(org(id, "/api-keys"), { body }),
  revokeKey: (id: string, keyId: string, body: Record<string, unknown>) =>
    authed<ApiKey>(org(id, `/api-keys/${encodeURIComponent(keyId)}/revoke`), { body }),
  webhooks: (id: string) => authed<{ webhooks: Webhook[] }>(org(id, "/webhooks")),
  createWebhook: (id: string, body: Record<string, unknown>) =>
    authed<Webhook & { secret: string; notice: string }>(org(id, "/webhooks"), { body }),
  disableWebhook: (id: string, hookId: string, body: Record<string, unknown>) =>
    authed<Webhook>(org(id, `/webhooks/${encodeURIComponent(hookId)}/disable`), { body }),
  rotateWebhook: (id: string, hookId: string, body: Record<string, unknown>) =>
    authed<Webhook & { secret: string; notice: string }>(
      org(id, `/webhooks/${encodeURIComponent(hookId)}/rotate`),
      { body },
    ),
};

/** USD micros (a decimal string) to a number of dollars, for display only. Money maths stays in bigint elsewhere. */
export function microsToUsd(m: string | null | undefined): number {
  if (!m || !/^\d+$/.test(m)) return 0;
  return Number(BigInt(m) / 10_000n) / 100;
}

export const ROLE_LABEL: Record<Role, string> = {
  owner: "Owner",
  approver: "Approver",
  buyer: "Buyer",
  viewer: "Viewer",
};
