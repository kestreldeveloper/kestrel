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

const OWNER_ACTIONS: [RegExp, 'add-member' | 'set-role' | 'set-policy' | 'create-api-key'][] = [
  [/^\/v1\/orgs\/([^/]+)\/members$/, 'add-member'],
  [/^\/v1\/orgs\/([^/]+)\/members\/([^/]+)\/role$/, 'set-role'],
  [/^\/v1\/orgs\/([^/]+)\/policy$/, 'set-policy'],
  [/^\/v1\/orgs\/([^/]+)\/api-keys$/, 'create-api-key'],
];

/**
 * For a test's own `post` helper: when `path` is an owner action (add member, role, policy, API key) and the token's
 * signer is known, the body with a step-up for it; otherwise the body unchanged (the route then refuses as it should).
 */
export async function signOwnerAction(
  app: AppLike,
  path: string,
  body: unknown,
  token: string | undefined,
  signer: StepUpSigner | undefined,
): Promise<unknown> {
  const action = OWNER_ACTIONS.find(([re]) => re.test(path));
  if (!action || !token || !signer || !body || typeof body !== 'object' || Array.isArray(body)) return body;
  const m = path.match(action[0]) ?? [];
  return withStepUp(app, {
    token,
    signer,
    purpose: action[1],
    orgId: m[1] ?? null,
    target: action[1] === 'set-role' ? (m[2] ?? null) : null,
    body: body as Record<string, unknown>,
  }).catch(() => body);
}
