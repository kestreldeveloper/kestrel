// Test-only: builds the `stepUp` proof for a privileged request (r2-ops-01), the way a client does: ask
// /v1/auth/step-up/options for the exact action, sign the challenge with a passkey the member holds (or the nonce
// with their wallet), then send the action body with `stepUp`. Not imported by app code.
import type { PrivateKeyAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import type { SoftAuthenticator } from '../accounts/testkit';
import type { StepUpPurpose } from './service';

type AppLike = { request: (path: string, init: RequestInit) => Response | Promise<Response> };

export type StepUpSigner = { auth: SoftAuthenticator } | { account: PrivateKeyAccount };

/** The body with a fresh `stepUp` for this action. Throws when the options request fails. */
export async function withStepUp(
  app: AppLike,
  a: {
    token: string;
    signer: StepUpSigner;
    purpose: StepUpPurpose;
    orgId?: string | null;
    target?: string | null;
    body?: Record<string, unknown>;
    origin?: string;
  },
): Promise<Record<string, unknown>> {
  const body = a.body ?? {};
  const r = await app.request('/v1/auth/step-up/options', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${a.token}` },
    body: JSON.stringify({ purpose: a.purpose, orgId: a.orgId ?? null, target: a.target ?? null, body }),
  });
  // biome-ignore lint/suspicious/noExplicitAny: loose test body
  const o = (await r.json()) as any;
  if (r.status !== 200) throw new Error(`step-up options ${r.status} ${JSON.stringify(o)}`);
  if ('auth' in a.signer) {
    if (!o.publicKey) throw new Error('no passkey step-up offered');
    return { ...body, stepUp: { assertion: a.signer.auth.assert(o.publicKey.challenge) } };
  }
  if (!o.wallet) throw new Error('no wallet step-up offered');
  const origin = a.origin ?? 'http://localhost:3000';
  const message = createSiweMessage({
    domain: new URL(origin).host,
    address: a.signer.account.address,
    statement: o.wallet.statement,
    uri: origin,
    version: '1',
    chainId: o.wallet.chainId,
    nonce: o.wallet.nonce,
    issuedAt: new Date(),
  });
  return { ...body, stepUp: { message, signature: await a.signer.account.signMessage({ message }) } };
}

type OwnerAction = {
  re: RegExp;
  purpose: StepUpPurpose;
  /** The step-up target from the path's captures (m[1] is the org id). */
  target: (m: RegExpMatchArray) => string | null;
};

/** Every owner route with a step-up (r2-ops-01, r3-auth-01), and the target it binds. */
export const OWNER_ACTIONS: OwnerAction[] = [
  { re: /^\/v1\/orgs\/([^/]+)\/members$/, purpose: 'add-member', target: () => null },
  { re: /^\/v1\/orgs\/([^/]+)\/members\/([^/]+)\/role$/, purpose: 'set-role', target: (m) => m[2] ?? null },
  {
    re: /^\/v1\/orgs\/([^/]+)\/members\/([^/]+)\/remove$/,
    purpose: 'remove-member',
    target: (m) => m[2] ?? null,
  },
  { re: /^\/v1\/orgs\/([^/]+)\/policy$/, purpose: 'set-policy', target: () => null },
  { re: /^\/v1\/orgs\/([^/]+)\/api-keys$/, purpose: 'create-api-key', target: () => null },
  {
    re: /^\/v1\/orgs\/([^/]+)\/api-keys\/([^/]+)\/revoke$/,
    purpose: 'revoke-api-key',
    target: (m) => m[2] ?? null,
  },
  { re: /^\/v1\/orgs\/([^/]+)\/webhooks$/, purpose: 'manage-webhook', target: () => 'create' },
  {
    re: /^\/v1\/orgs\/([^/]+)\/webhooks\/([^/]+)\/(disable|rotate)$/,
    purpose: 'manage-webhook',
    target: (m) => `${m[3]}:${m[2]}`,
  },
];

/**
 * For a test's own `post` helper: when `path` is an owner action with a step-up and the token's signer is known, the
 * body with a step-up for it; otherwise the body unchanged (the route then refuses as it should). An undefined body
 * counts as `{}` for the body-less owner actions (remove a member, revoke a key, disable or rotate a webhook).
 */
export async function signOwnerAction(
  app: AppLike,
  path: string,
  body: unknown,
  token: string | undefined,
  signer: StepUpSigner | undefined,
): Promise<unknown> {
  const action = OWNER_ACTIONS.find((x) => x.re.test(path));
  const b = body ?? {};
  if (!action || !token || !signer || typeof b !== 'object' || Array.isArray(b)) return body;
  if ('stepUp' in (b as Record<string, unknown>)) return body; // already confirmed by the caller
  const m = path.match(action.re) ?? ([] as unknown as RegExpMatchArray);
  return withStepUp(app, {
    token,
    signer,
    purpose: action.purpose,
    orgId: m[1] ?? null,
    target: action.target(m),
    body: b as Record<string, unknown>,
  }).catch(() => body);
}
