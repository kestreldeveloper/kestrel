import React from "react";
import {
  ArrowUpRight,
  BookOpen,
  FileText,
  FlaskConical,
  KeyRound,
  Package,
  Repeat,
  ShieldCheck,
  Terminal,
  TriangleAlert,
  Webhook,
  Wallet,
} from "lucide-react";
import { Button } from "./components.jsx";
import { Contents, Facts, Sample, Topic } from "./Docs.jsx";
import { samples } from "./developerSamples.js";
import { config } from "../config";

// The sandbox is a separate instance of the API. Set this to false if it is ever switched off: the page then does
// not mention it.
const SHOW_SANDBOX = true;
const SANDBOX_API = "https://sandbox-api.get-kestrel.com";

const topics = [
  ["key", "Get a key", KeyRound],
  ...(SHOW_SANDBOX ? [["sandbox", "Sandbox", FlaskConical]] : []),
  ["scopes", "Scopes", ShieldCheck],
  ["first-call", "First call", Terminal],
  ["create-order", "Create an order", Wallet],
  ["idempotency", "Idempotency", Repeat],
  ["errors", "Errors & limits", TriangleAlert],
  ["webhooks", "Webhooks", Webhook],
  ["openapi", "OpenAPI file", FileText],
  ["sdks", "SDKs", Package],
];

// The routes that read the header (app/src/app.ts and modules/batches/routes.ts).
const keyed = [
  ["/v1/checkout/quote", "Order without an organization"],
  ["/v1/checkout/{id}/submitted", "Report a payment"],
  ["/v1/checkout/{id}/topup", "Second payment of a card"],
  ["/v1/topup/quote", "Funds from another chain"],
  ["/v1/orgs/{id}/batches", "Upload a batch"],
];

export function Developers() {
  const api = config.apiUrl;
  const code = samples(api, SANDBOX_API);
  return (
    <div className="kd">
      <header className="kd-hero">
        <div>
          <span className="kd-brow">
            Developers <span /> REST API v1
          </span>
          <h1>From an API key to your first call</h1>
          <p>
            Read your ledger, build a card order for your organization to sign and verify the
            webhooks Kestrel sends you.
          </p>
        </div>
        <Button href="/dashboard/developers">
          Open workspace <ArrowUpRight size={16} />
        </Button>
      </header>
      <div className="kd-layout">
        <Contents topics={topics} label="Developer topics" />
        <article className="kd-body">
          <Topic id="key" title="Get a key">
            <ol className="kd-steps">
              <li>
                An organization owner opens <a href="/dashboard/developers">Developers</a> in the
                workspace and chooses <strong>Create key</strong>.
              </li>
              <li>
                Name it and pick its scopes. For the steps on this page, choose{" "}
                <code>ledger:read</code>, <code>orders:read</code> and <code>orders:write</code>.
              </li>
              <li>
                The owner confirms with a passkey or wallet. Copy the key then: it is shown once.
                Kestrel keeps only its prefix and a hash.
              </li>
            </ol>
            <p>
              A key starts with <code>kst_</code> and belongs to one organization. Send it as{" "}
              <code>Authorization: Bearer</code> from your server, never from a browser or an app
              you ship. An owner can revoke it at any time.
            </p>
          </Topic>

          {SHOW_SANDBOX && (
            <Topic id="sandbox" title="Try it in the sandbox">
              <p>
                The sandbox is a separate instance of the API on Robinhood Chain testnet with a mock
                card provider. No money moves and no card is real. It has its own organizations and
                keys. Its keys start with <code>kst_test_</code>, and each API refuses the other’s
                keys.
              </p>
              <Facts
                mono
                rows={[
                  ["Base URL", SANDBOX_API],
                  ["Chain", "Robinhood Chain testnet, ID 46630"],
                ]}
              />
              <p>
                Ask for a test key. There is no sign-up: the answer holds a new test organization
                and its key, shown once.
              </p>
              <Sample name="POST /v1/sandbox/keys" text={code.sandboxKey} />
              <p>
                The sandbox cannot build a real payment, so the quote routes below answer 409 there.
                Create a simulated order instead, with <code>orders:write</code>. Your spend policy
                and approvals still apply, and there is nothing to sign.
              </p>
              <Sample name="POST /v1/sandbox/orders" text={code.sandboxOrder} />
              <p>
                Move it along with <code>pay</code>, then <code>deliver</code>, or <code>fail</code>
                . Your webhooks are sent as they are on the live API.
              </p>
              <Sample name="POST /v1/sandbox/orders/{id}/move" text={code.sandboxMove} />
            </Topic>
          )}

          <Topic id="scopes" title="Scopes">
            <p>Give a key only what its job needs. A request outside its scopes is refused.</p>
            <Facts
              mono
              rows={[
                ["orders:read", "Read orders, approval requests and the spend policy."],
                ["orders:write", "Build card orders and ask for their approval."],
                [
                  "batches:write",
                  "Upload bulk batches, ask for their approval and build their payment.",
                ],
                ["webhooks:write", "Add, list, rotate and disable webhook endpoints."],
                ["ledger:read", "Read the ledger statement."],
              ]}
            />
            <p>
              Members, the spend policy, API keys and approving a request stay with people signed in
              to the workspace.
            </p>
          </Topic>

          <Topic id="first-call" title="Make a first read call">
            <p>
              <code>GET /v1/ledger</code> needs <code>ledger:read</code>. The answer holds your{" "}
              <code>orgId</code>, which the organization routes take in their path, with the
              period’s <code>rows</code> and <code>totals</code>. A new organization has no rows
              yet.
            </p>
            <Sample name="curl" text={code.readCurl} />
            <Sample name="TypeScript" text={code.readTs} />
            <Sample name="Python" text={code.readPy} />
            <p className="kd-small">
              The period starts at the first of the current month (UTC). Set it with{" "}
              <code>from</code> and <code>to</code>, and add <code>format=csv</code> for a file.
            </p>
          </Topic>

          <Topic id="create-order" title="Create an order">
            <p>
              Pick a <code>productId</code> from the catalog, which needs no key.
            </p>
            <Sample name="GET /v1/catalog" text={code.catalog} />
            <p>
              Then ask for the order with <code>orders:write</code>. <code>buyer</code> is the
              address that will sign and pay. <code>amountUsd</code> is text with up to two
              decimals. <code>cardholderName</code>, <code>memo</code>, <code>costCenter</code> and{" "}
              <code>approvalRequestId</code> are optional fields, though your spend policy may
              require the memo, cost center or approval.
            </p>
            <Sample name="POST /v1/orgs/{orgId}/checkout/quote" text={code.order} />
            <p>
              The answer is an unsigned payment: <code>calls</code> for your organization to sign
              and send on Robinhood Chain before <code>lockedUntil</code>. Kestrel never signs for
              an organization. Money fields ending in <code>Micros</code> are USD with six decimals,
              as text.
            </p>
            <Sample name="201 Created (shortened)" text={code.answer} />
            <p>Check the calls before anything is signed. The SDKs do it for you.</p>
            <Sample name="TypeScript check" text={code.checkTs} />
            <Sample name="Python check" text={code.checkPy} />
            <p>After sending the transaction, report its hash. An ETH payment sends both hashes.</p>
            <Sample name="POST /v1/checkout/{orderId}/submitted" text={code.submitted} />
            <Facts
              rows={[
                [
                  "Approval needed",
                  "The quote answers 403 with the reason. Send the same proposal to POST /v1/orgs/{orgId}/approvals, have your approvers sign in the workspace, then quote again with approvalRequestId.",
                ],
                [
                  "Two payments",
                  "If the answer has topupRequired, this payment issues the card. Once GET /v1/checkout/{orderId} shows progress.topup.due, build the second payment with POST /v1/checkout/{orderId}/topup and sign it too.",
                ],
                [
                  "Two payments in a batch",
                  "Each card has its own orderId, in the rows of GET /v1/orgs/{orgId}/batches/{batchId}. Once a row has orderStatus issued, send its orderId to POST /v1/checkout/{orderId}/topup with the wallet that paid the batch as buyer, then sign that payment. Or load the card on its order page.",
                ],
                [
                  "Expired quotes",
                  "GET /v1/checkout/{orderId} answers with quoteExpired and no calls when the quote is no longer kept, and for every card of a batch. That answer cannot be paid; progress still says whether the card can be loaded.",
                ],
              ]}
            />
          </Topic>

          <Topic id="idempotency" title="Retry with Idempotency-Key">
            <p>
              Send <code>Idempotency-Key</code>, 8 to 128 visible characters such as a UUID, and
              reuse it when you retry. For 24 hours the same key and body return the first answer
              with <code>idempotent-replayed: true</code>. A different body, or a retry while the
              first is still running, answers 409. A 5xx answer is not stored.
            </p>
            <div className="kd-routes">
              {keyed.map(([path, use]) => (
                <div key={path}>
                  <span className="kd-post">POST</span>
                  <code>{path}</code>
                  <span>{use}</span>
                </div>
              ))}
            </div>
            <aside className="kd-note">
              <strong>Organization orders</strong>
              <code>POST /v1/orgs/&#123;id&#125;/checkout/quote</code> does not read this header. A
              repeat builds a second order. Nothing is paid until you sign one, so list your orders
              before you retry.
            </aside>
          </Topic>

          <Topic id="errors" title="Errors and rate limits">
            <p>
              Every error has the same shape. Branch on <code>code</code>; <code>message</code> is
              for people. Some errors add <code>details</code>.
            </p>
            <Sample name="Error body" text={code.error} />
            <Facts
              mono
              rows={[
                ["400 VALIDATION", "A field is missing or malformed."],
                ["401 UNAUTHENTICATED", "The key is wrong or revoked."],
                [
                  "403 FORBIDDEN",
                  "Missing scope, another organization, or the spend policy refuses.",
                ],
                ["404 NOT_FOUND", "No such record."],
                [
                  "409 CONFLICT",
                  "Something else is in progress, or an idempotency key was reused.",
                ],
                ["429 RATE_LIMITED", "Wait for the seconds in the retry-after header."],
                ["5xx", "The service or a provider could not take the request. Retry later."],
              ]}
            />
            <p>
              The ledger answers 401 to a key without <code>ledger:read</code>. Send bodies as{" "}
              <code>Content-Type: application/json</code>.
            </p>
            <h3>Default limits</h3>
            <Facts
              rows={[
                ["Per key", "120 requests a minute."],
                ["Per organization", "600 requests a minute across its keys."],
                [
                  "New orders",
                  "10 a minute per client network and 30 a minute per organization. Card spending limits can also answer 429.",
                ],
              ]}
            />
          </Topic>

          <Topic id="webhooks" title="Verify a webhook">
            <p>
              Add an HTTPS endpoint on the <a href="/dashboard/developers">Developers</a> screen, or
              with a <code>webhooks:write</code> key. The signing secret is shown once.
            </p>
            <Facts
              mono
              rows={[
                ["order.paid", "data: orderId, status"],
                ["order.review", "data: orderId, status, supportId when there is one"],
                ["card.delivered", "data: orderId, status, cardId, last4 and supportId when known"],
                [
                  "card.activated",
                  "Same fields as card.delivered. The current Provider does not report activation, so it is not sent.",
                ],
                ["card.failed", "Same fields as card.delivered."],
                ["batch.completed", "data: batchId, status, rows, ok, failed"],
              ]}
            />
            <p>
              The body is <code>{"{ id, type, created, data }"}</code>. The{" "}
              <code>kestrel-signature</code> header is{" "}
              <code>t=&lt;unix seconds&gt;,v1=&lt;hex&gt;</code>, an HMAC-SHA256 of{" "}
              <code>{"<t>.<raw body>"}</code> keyed with your secret. Refuse a timestamp more than
              300 seconds old.
            </p>
            <Sample name="Node.js receiver" text={code.webhookJs} />
            <Sample name="Python check" text={code.webhookPy} />
            <Facts
              rows={[
                [
                  "Answer",
                  "Any 2xx, fast. Slower than 2.5 seconds counts against the endpoint and 5 seconds is a timeout. Redirects are not followed.",
                ],
                [
                  "Retries",
                  "Up to 8 attempts over about 24 hours: after 1 and 5 minutes, 30 minutes, 2, 5, 8 and 8 hours. Each attempt is signed again.",
                ],
                [
                  "Duplicates",
                  "Keep the event id (also in kestrel-event-id) and handle it once. A retry may arrive after a later event.",
                ],
                ["Disabled", "20 failed or slow deliveries in a row turn the endpoint off."],
              ]}
            />
          </Topic>

          <Topic id="openapi" title="OpenAPI file">
            <p>
              The API serves its OpenAPI 3.1 description, with no key needed, at{" "}
              <a href={api + "/v1/openapi.json"}>{api}/v1/openapi.json</a>.
            </p>
          </Topic>

          <Topic id="sdks" title="TypeScript and Python SDKs">
            <p>
              The SDKs are in the Kestrel repository, in <code>sdk/</code> and{" "}
              <code>sdk-python/</code>. They are not published to npm or PyPI, so build or install
              them from those folders.
            </p>
            <p>
              They cover the catalog, checkout and top-up calls and check every payment before you
              sign. They have no ledger or organization methods yet: call those routes over HTTP, as
              above.
            </p>
            <a className="kd-more" href="/docs">
              <BookOpen size={15} /> Read the product documentation
            </a>
          </Topic>
        </article>
      </div>
    </div>
  );
}
