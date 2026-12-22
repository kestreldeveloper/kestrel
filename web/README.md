# Website

`web/` is the website at get-kestrel.com: a TanStack Start app (Vite, server-rendered shell, React pages). The design,
copy and animations are the design team's; the pages that move money run on the real API through `src/lib/`:

| Route | Uses |
| --- | --- |
| `/`, `/pricing`, `/blog`, `/blog/<guide>`, `/waitlist`, `/docs`, `/case-study`, `/privacy`, `/terms` | static content; the interest form stores only in the visitor's browser |
| `/checkout` | `GET /v1/catalog`, `POST /v1/checkout/quote` (or `POST /v1/orgs/:id/checkout/quote` and `POST /v1/orgs/:id/approvals` from the workspace), decode-before-sign, `POST /v1/checkout/:id/submitted`, cross-chain top-up via `POST /v1/topup/quote` |
| `/order`, `/order/:id` | `GET /v1/checkout/:id`; loading the card: `POST /v1/checkout/:id/topup`, decoded before signing |
| `/status` | `GET /health`, `GET /v1/catalog`, the chain's RPC |
| `/contracts` | `src/config/contracts.json` (deployment record) |
| `/dashboard` | sign-in (`/v1/auth/*`, passkey or wallet), create or join an org, then orders, bulk batches, approvals, ledger and audit log, team, API keys, webhooks, policy, support, each under `/v1/orgs/:id/...`; owner changes ask for a fresh passkey or wallet proof. Card pools say "not available at launch". |

The browser keeps the session token in sessionStorage for the tab only. The sample workspace with invented data
(`src/kestrel/dashboard.jsx`) is built only with `VITE_DEMO=1` and is never the get-kestrel.com build.

Settings (Vercel project, root directory `web`, framework TanStack Start; `web/vercel.json` pins the install and build
commands). Environment variables, all read at build time:
- `VITE_API_URL`: API origin, default `https://api.get-kestrel.com`; it is also the only API host in the CSP.
- `VITE_FEE_SAFE`: the fee Safe address; empty refuses every checkout, so a build with `SITE_LAUNCHED=1` fails without it.
- `VITE_WC_PROJECT_ID`: WalletConnect project id (optional; adds WalletConnect hosts to the CSP).
- `SITE_LAUNCHED`: leave unset until launch. Unset, every response carries `X-Robots-Tag: noindex, nofollow` and
  `/robots.txt` disallows everything; `SITE_LAUNCHED=1` and a redeploy lifts both.

Headers (CSP limited to the API, the RPCs and Relay hosts checkout uses, HSTS, frame denial, referrer and permissions
policy) are set for every path in `web/site-headers.ts`, through the build's route rules and the server.

Checks: `bun run lint`, `typecheck`, `test` and `build` run in CI. The browser checks need Chrome and a local server:
`bun run build && bun run start` (port 5192) then `bun run checks` (every route at 390, 768, 1280 and 1920 px, headers,
robots, removed claims, and the signed-in workspace, checkout and order pages against an invented API answered in the
browser); `bun run dev:demo` (port 5193) then `bun run checks:demo` for the sample workspace's own suite.
Screenshots go to `web/checks/results/`. Font licences: `web/licenses/fonts-OFL.txt`.
