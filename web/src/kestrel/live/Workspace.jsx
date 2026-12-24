// The signed-in workspace on the real Kestrel API: passkey or wallet sign-in, then the organization's orders, bulk
// batches, approvals, ledger, team, API keys, webhooks, policy and support, in the same shell and styles as the
// sample workspace (dashboard.jsx). Every figure here comes from the API; nothing is simulated.
import { useLocation } from "@tanstack/react-router";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import {
  LayoutGrid,
  CreditCard,
  Users,
  FileSpreadsheet,
  CheckCheck,
  Layers,
  Receipt,
  Code2,
  SlidersHorizontal,
  LifeBuoy,
  ArrowUpRight,
  ArrowRight,
  Download,
  Search,
  X,
  Check,
  ShieldCheck,
  Clock3,
  CircleAlert,
  Settings2,
  KeyRound,
  Wallet,
  Plus,
} from "lucide-react";
import "../workspace.css";
import { Navigation, PageTitle, Activity, Currency } from "../Overview.jsx";
import { Brand, Button, Badge, Dialog, CopyButton, download } from "../components.jsx";
import { money, toCSV } from "../workspace.js";
import { WalletProviders } from "./Providers";
import { WalletButton } from "./WalletButton";
import { Bulk } from "./Bulk";
import { Address } from "./ui";
import {
  API_SCOPES,
  ROLE_LABEL,
  WEBHOOK_EVENTS,
  auth,
  chooseOrg,
  chosenOrg,
  makeCredential,
  microsToUsd,
  orgApi,
  sessionToken,
  withStepUp,
} from "../../lib/account";
import { cardInfo, cardName } from "../../lib/cardInfo";
import { bulkApi, STATUS_TEXT } from "../../lib/bulk";
import { POLICY_LOADING, approvalRule, policyBody, readPolicy } from "../../lib/policy";

const routes = [
  ["overview", "Overview", LayoutGrid],
  ["cards", "Cards", CreditCard],
  ["bulk", "Bulk payouts", FileSpreadsheet],
  ["approvals", "Approvals", CheckCheck],
  ["pools", "Card pools", Layers],
  ["ledger", "Ledger", Receipt],
  ["team", "Team", Users],
  ["developers", "Developers", Code2],
  ["settings", "Settings", SlidersHorizontal],
  ["support", "Support", LifeBuoy],
];
const descriptions = {
  cards: "Every prepaid payout, from request to recipient.",
  bulk: "Validate a CSV and review the batch total before submitting it.",
  approvals: "Review payouts and batches before funding.",
  pools: "Prepared inventory for repeatable payout programs.",
  ledger: "Keep the amount, purpose, and receipt together.",
  team: "The right responsibility for every member.",
  developers: "Build payouts into your own product.",
  settings: "Set the budget, per-card cap and approval threshold.",
  support: "Find a payout and understand its next step.",
};

/** Order states of the API, as the workspace shows them. */
const STATUS = {
  quoted: ["Awaiting payment", "blue"],
  built: ["Awaiting payment", "blue"],
  landed: ["Processing", "blue"],
  bridged: ["Processing", "blue"],
  paid: ["Issuing", "blue"],
  issued: ["Issued, not loaded", "amber"],
  fulfilled: ["Delivered", "green"],
  refunded: ["Refunded", undefined],
  expired: ["Expired", undefined],
  review: ["Under review", "red"],
};
const statusLabel = (s) => STATUS[s]?.[0] ?? s;
const productLabel = (id) => (cardInfo(id) ? cardName(id) : id);
const errorText = (e) => {
  const m = e?.shortMessage || e?.message || String(e);
  return /reject|denied|cancel|NotAllowedError|AbortError/i.test(e?.name + m)
    ? "You cancelled the request."
    : m;
};

/** No payment of these was seen: what they carry is a quoted total. */
const UNPAID = new Set(["quoted", "built", "expired"]);

/** An API order as a row of the shared components (Activity chart, search). */
export function asCard(o) {
  return {
    id: o.orderId,
    name: o.memo || productLabel(o.productId),
    email: statusLabel(o.status),
    amount: microsToUsd(o.amountMicros),
    total: UNPAID.has(o.status)
      ? 0
      : microsToUsd((BigInt(o.totalMicros) + BigInt(o.loadPaidMicros ?? 0)).toString()),
    costCenter: o.costCenter || "",
    status: o.status,
    created: o.createdAt,
    raw: o,
  };
}

function Field({ label, children }) {
  return (
    <label className="k-field">
      {label}
      {children}
    </label>
  );
}
function Empty({ title, children }) {
  return (
    <div className="empty-state">
      <h3>{title}</h3>
      <p>{children}</p>
    </div>
  );
}
function Status({ status }) {
  const [label, tone] = STATUS[status] ?? [status];
  return (
    <span className="status-tag" data-color={tone}>
      <span className="status-dot" />
      {label}
    </span>
  );
}
function Problem({ error }) {
  if (!error) return null;
  return (
    <p className="form-error" role="alert">
      {errorText(error)}
    </p>
  );
}
function NotAtLaunch({ title = "Card pools", children }) {
  return (
    <section className="k-glass dashboard-panel ws-not-at-launch">
      <div className="panel-heading">
        <h2>{title}</h2>
        <Badge>Not available at launch</Badge>
      </div>
      <p className="notice">
        {children ||
          "Card pools need provider support and are not available at launch. Order single payouts or bulk batches instead."}
      </p>
    </section>
  );
}

function Orders({ cards }) {
  return (
    <div className="table-scroll">
      <table className="k-table">
        <thead>
          <tr>
            <th>Order</th>
            <th>Card</th>
            <th>Amount</th>
            <th>Total paid</th>
            <th>Status</th>
            <th>Cost center</th>
            <th>Created</th>
          </tr>
        </thead>
        <tbody>
          {cards.map((c) => (
            <tr key={c.id}>
              <td>
                <a className="order-link mono" href={"/order/" + encodeURIComponent(c.id)}>
                  {c.id.replace("ord_", "").slice(0, 12)} <ArrowUpRight size={13} />
                </a>
              </td>
              <td>
                {productLabel(c.raw.productId)}
                {c.raw.memo && <small>{c.raw.memo}</small>}
              </td>
              <td className="mono">{money(c.amount)}</td>
              <td className="mono">{money(c.total)}</td>
              <td>
                <Status status={c.status} />
              </td>
              <td>{c.costCenter || "—"}</td>
              <td>{new Date(c.created).toLocaleDateString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- sign-in

function AuthScreen({ onDone, initialMode = "signin" }) {
  const [mode, setMode] = useState(initialMode);
  const [method, setMethod] = useState("passkey");
  const [name, setName] = useState("");
  const [code, setCode] = useState(() => new URLSearchParams(location.search).get("invite") || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const { isConnected } = useAccount();
  const passkeys = typeof window !== "undefined" && !!window.PublicKeyCredential;
  useEffect(() => {
    if (code) setMode("invite");
  }, []); // eslint-disable-line
  async function go() {
    setBusy(true);
    setError(null);
    try {
      if (mode === "signin") {
        if (method === "passkey") await auth.passkey();
        else await auth.wallet();
      } else if (mode === "create") {
        if (!name.trim()) throw new Error("Enter your organization’s name.");
        await auth.createOrg(name.trim(), await makeCredential(method, name.trim(), "create-org"));
      } else {
        if (!/^kin_[A-Za-z0-9_-]{32}$/.test(code.trim()))
          throw new Error("Paste the invite code you were sent. It starts with kin_.");
        await auth.acceptInvite(code, await makeCredential(method, "Member", "accept-invite"));
      }
      onDone();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  const action =
    mode === "signin"
      ? method === "passkey"
        ? "Sign in with a passkey"
        : "Sign in with your wallet"
      : mode === "create"
        ? method === "passkey"
          ? "Create with a passkey"
          : "Create with your wallet"
        : method === "passkey"
          ? "Join with a passkey"
          : "Join with your wallet";
  return (
    <div className="workspace ws-auth">
      <section className="k-glass ws-auth-card live-page ws-embedded">
        <Brand />
        <h1>
          {mode === "signin"
            ? "Sign in to your workspace"
            : mode === "create"
              ? "Create an organization"
              : "Join an organization"}
        </h1>
        <div className="ws-toggle ws-auth-tabs" role="group" aria-label="Account">
          {[
            ["signin", "Sign in"],
            ["create", "New organization"],
            ["invite", "I have an invite"],
          ].map(([k, l]) => (
            <button key={k} type="button" aria-pressed={mode === k} onClick={() => setMode(k)}>
              {l}
            </button>
          ))}
        </div>
        {mode === "create" && (
          <Field label="Organization name">
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
          </Field>
        )}
        {mode === "invite" && (
          <Field label="Invite code">
            <input
              className="mono"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="kin_…"
              spellCheck={false}
            />
          </Field>
        )}
        <div className="ws-toggle" role="group" aria-label="Sign in with">
          <button
            type="button"
            aria-pressed={method === "passkey"}
            onClick={() => setMethod("passkey")}
            disabled={!passkeys}
          >
            <KeyRound size={14} /> Passkey
          </button>
          <button
            type="button"
            aria-pressed={method === "wallet"}
            onClick={() => setMethod("wallet")}
          >
            <Wallet size={14} /> Wallet
          </button>
        </div>
        {method === "wallet" && !isConnected ? (
          <WalletButton />
        ) : (
          <Button disabled={busy} onClick={go}>
            {busy ? "Waiting for your confirmation…" : action} <ArrowRight size={15} />
          </Button>
        )}
        <Problem error={error} />
        <p className="notice">
          {method === "passkey"
            ? "Your device keeps the passkey. Kestrel stores only its public key."
            : "Your wallet signs a sign-in message for this site. It sends no transaction and costs nothing."}
        </p>
        <a className="text-link" href="/">
          Back to website <ArrowUpRight size={14} />
        </a>
      </section>
    </div>
  );
}

function OrgPicker({ memberships, onPick, onSignOut, onNew }) {
  const [names, setNames] = useState({});
  useEffect(() => {
    memberships.forEach((m) =>
      orgApi
        .get(m.orgId)
        .then((o) => setNames((n) => ({ ...n, [m.orgId]: o.name })))
        .catch(() => undefined),
    );
  }, [memberships]);
  return (
    <div className="workspace ws-auth">
      <section className="k-glass ws-auth-card">
        <Brand />
        <h1>{memberships.length ? "Choose an organization" : "No organization yet"}</h1>
        {memberships.map((m) => (
          <Button subtle key={m.orgId} onClick={() => onPick(m.orgId)}>
            {names[m.orgId] || m.orgId} · {ROLE_LABEL[m.role]}
          </Button>
        ))}
        {!memberships.length && (
          <p className="notice">
            This sign-in is not a member of any organization. Create one, or join with an invite
            code.
          </p>
        )}
        <Button onClick={onNew}>
          <Plus size={15} /> Create or join an organization
        </Button>
        <Button subtle onClick={onSignOut}>
          Sign out
        </Button>
      </section>
    </div>
  );
}

export default function Workspace() {
  return (
    <WalletProviders>
      <Gate />
    </WalletProviders>
  );
}

function Gate() {
  const [info, setInfo] = useState(null);
  const [orgId, setOrgId] = useState(() => chosenOrg());
  const [adding, setAdding] = useState(false);
  const load = useCallback(() => {
    if (!sessionToken()) {
      setInfo({ signedIn: false, memberships: [] });
      return;
    }
    auth
      .session()
      .then(setInfo)
      .catch(() => setInfo({ signedIn: false, memberships: [] }));
  }, []);
  useEffect(load, [load]);
  if (!info) return <div className="workspace ws-auth" aria-busy="true" />;
  const signOut = async () => {
    await auth.logout().catch(() => undefined);
    setOrgId(null);
    setInfo({ signedIn: false, memberships: [] });
  };
  if (!info.signedIn || adding)
    return (
      <AuthScreen
        initialMode={adding ? "create" : "signin"}
        onDone={() => {
          setAdding(false);
          setOrgId(chosenOrg());
          load();
        }}
      />
    );
  const memberships = info.memberships;
  const current =
    memberships.find((m) => m.orgId === orgId) ||
    (memberships.length === 1 ? memberships[0] : null);
  if (!current)
    return (
      <OrgPicker
        memberships={memberships}
        onPick={(id) => {
          chooseOrg(id);
          setOrgId(id);
        }}
        onSignOut={signOut}
        onNew={() => setAdding(true)}
      />
    );
  if (current.orgId !== chosenOrg()) chooseOrg(current.orgId);
  return (
    <LiveDashboard
      key={current.orgId}
      membership={current}
      principal={info.principal}
      onSignOut={signOut}
      onSwitchOrg={
        memberships.length > 1
          ? () => {
              chooseOrg(null);
              setOrgId(null);
            }
          : null
      }
    />
  );
}

// ---------------------------------------------------------------- the workspace

const collapseKey = "kestrel.sidebar.compact";

function LiveDashboard({ membership, principal, onSignOut, onSwitchOrg }) {
  const { pathname, searchStr } = useLocation();
  const orgId = membership.orgId;
  const [compact, setCompact] = useState(() => {
    try {
      return localStorage.getItem(collapseKey) === "1";
    } catch {
      return false;
    }
  });
  const part = pathname.split("/")[2] || "overview";
  const route = routes.some((x) => x[0] === part) ? part : "overview";
  const [menu, setMenu] = useState(false);
  const [notice, setNotice] = useState("");
  const [org, setOrg] = useState(null);
  const [orders, setOrders] = useState([]);
  const [policy, setPolicy] = useState(POLICY_LOADING);
  const [batches, setBatches] = useState([]);
  const [loadError, setLoadError] = useState(null);
  const role = org?.you?.role ?? membership.role;
  // the policy is read on its own: its failure is shown where the limits are shown, and only the newest read counts
  const policyRead = useRef(0);
  const loadPolicy = useCallback(async () => {
    const n = ++policyRead.current;
    const p = await readPolicy(() => orgApi.policy(orgId));
    if (n === policyRead.current) setPolicy(p);
  }, [orgId]);
  const load = useCallback(async () => {
    setLoadError(null);
    void loadPolicy();
    try {
      const [o, list, b] = await Promise.all([
        orgApi.get(orgId),
        orgApi.orders(orgId, 100),
        bulkApi.list({ orgId, token: sessionToken() ?? "" }).catch(() => ({ batches: [] })),
      ]);
      setOrg(o);
      setOrders(list.orders);
      setBatches(b.batches);
    } catch (e) {
      setLoadError(e);
    }
  }, [orgId, loadPolicy]);
  useEffect(() => {
    void load();
  }, [load]);
  useLayoutEffect(() => {
    setMenu(false);
    setNotice("");
  }, [pathname, searchStr]);
  function toggleCompact() {
    try {
      localStorage.setItem(collapseKey, compact ? "0" : "1");
    } catch {}
    setCompact(!compact);
  }
  const cards = orders.map(asCard);
  const pending = batches.filter((b) => b.status === "awaiting_approval");
  const canBuy = ["owner", "buyer"].includes(role);
  const canApprove = ["owner", "approver"].includes(role);
  const owner = role === "owner";
  const confirm = (purpose, target, body) => withStepUp(principal, purpose, orgId, target, body);
  const title = routes.find((x) => x[0] === route)[1];
  const open = (id) => location.assign("/order/" + encodeURIComponent(id));
  const live = {
    roleLabel: ROLE_LABEL[role] ?? role,
    onSignOut,
    onSwitchOrg,
    onNewPayout: () => location.assign("/checkout?org=" + encodeURIComponent(orgId)),
  };
  const shared = { orgId, role, owner, confirm, setNotice, reload: load, reloadPolicy: loadPolicy };
  return (
    <div className={"workspace" + (compact ? " ws-compact" : "")}>
      <div className="workspace-main">
        <Navigation
          compact={compact}
          toggleCompact={toggleCompact}
          state={{ org: org?.name ?? "Organization", cards }}
          role={live.roleLabel}
          setRole={() => undefined}
          menu={menu}
          setMenu={setMenu}
          route={route}
          routes={routes}
          pending={pending}
          setModal={() => undefined}
          setNotice={setNotice}
          open={open}
          blocked={false}
          live={live}
        />
        <main className="workspace-content" key={route} data-page={route}>
          <PageTitle
            title={title}
            route={route}
            description={
              route === "overview"
                ? `${org?.name ?? "Your organization"} · ${live.roleLabel}`
                : descriptions[route]
            }
            canBuy={canBuy}
            live={live}
          />
          {notice && (
            <div className="workspace-toast" role="status">
              <Check size={15} />
              <span>{notice}</span>
              <button
                className="icon-button"
                aria-label="Dismiss notice"
                onClick={() => setNotice("")}
              >
                <X size={15} />
              </button>
            </div>
          )}
          {loadError && (
            <div className="workspace-toast" role="alert">
              <CircleAlert size={15} />
              <span>{errorText(loadError)}</span>
              <Button subtle onClick={load}>
                Try again
              </Button>
            </div>
          )}
          {route === "overview" && <LiveOverview cards={cards} policy={policy} pending={pending} />}
          {route === "cards" && <CardsScreen cards={cards} searchStr={searchStr} />}
          {route === "bulk" && (
            <Bulk org={{ orgId, token: sessionToken() ?? "" }} canBuy={canBuy} />
          )}
          {route === "approvals" && (
            <ApprovalsScreen
              {...shared}
              canApprove={canApprove}
              policy={policy}
              searchStr={searchStr}
            />
          )}
          {route === "pools" && <NotAtLaunch />}
          {route === "ledger" && <LedgerScreen {...shared} cards={cards} />}
          {route === "team" && <TeamScreen {...shared} principal={principal} />}
          {route === "developers" && <DevelopersScreen {...shared} />}
          {route === "settings" && (
            <SettingsScreen {...shared} policy={policy} onSignOut={onSignOut} />
          )}
          {route === "support" && <SupportScreen />}
          <footer className="workspace-footer">
            <span>Kestrel · Workspace</span>
            <a href="/docs">Documentation</a>
            <a href="/status">Status</a>
            <a href="/privacy">Privacy</a>
            <a href="/">
              Website <ArrowUpRight size={12} />
            </a>
          </footer>
        </main>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- overview

function periodStart(period) {
  const d = new Date();
  if (period === "day")
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  if (period === "week") {
    const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
    return start;
  }
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}
const COUNTS = new Set(["landed", "bridged", "paid", "issued", "fulfilled", "review"]);

export function LiveOverview({ cards, policy: state, pending }) {
  const policy = state.policy;
  const recent = [...cards].sort((a, b) => b.created.localeCompare(a.created)).slice(0, 5);
  const budget = policy?.budgetUsd ? Number(policy.budgetUsd) : null;
  const since = periodStart(policy?.budgetPeriod);
  const used = cards
    .filter((c) => COUNTS.has(c.status) && new Date(c.created) >= since)
    .reduce((t, c) => t + c.amount, 0);
  const pct = budget ? Math.min(100, (100 * used) / budget) : 0;
  const groups = [
    [CheckCheck, "Delivered", cards.filter((c) => c.status === "fulfilled"), "cards", "green"],
    [Clock3, "Awaiting approval", pending, "approvals", "amber"],
    [
      CreditCard,
      "In progress",
      cards.filter((c) => ["built", "landed", "bridged", "paid", "issued"].includes(c.status)),
      "cards",
      "blue",
    ],
    [CircleAlert, "Under review", cards.filter((c) => c.status === "review"), "cards", "red"],
  ];
  return (
    <>
      <div className="ws-overview">
        <Activity cards={cards} />
        <section className="ws-panel ws-pool">
          <div className="ws-panel-title">
            <h2>Card pools</h2>
          </div>
          <div className="empty-state">Not available at launch.</div>
          <div className="ws-pool-line">
            <span>
              <Layers size={15} />
              Single payouts and batches only
            </span>
          </div>
        </section>
        <section className="ws-panel ws-recent">
          <div className="ws-panel-title">
            <h2>Recent payouts</h2>
            <a className="text-link" href="/dashboard/cards">
              View all <ArrowUpRight size={14} />
            </a>
          </div>
          {recent.length ? <Orders cards={recent} /> : <p className="notice">No payouts yet.</p>}
        </section>
        <section className="ws-panel ws-budget">
          <div className="ws-panel-title">
            <h2>Workspace budget</h2>
            <a aria-label="View spend policy" className="icon-button" href="/dashboard/settings">
              <Settings2 size={17} />
            </a>
          </div>
          {budget ? (
            <div className="ws-utilization">
              <div className="ws-donut" style={{ "--share": pct + "%" }}>
                <span>{Number(pct.toFixed(1))}%</span>
              </div>
              <div>
                <div className="ws-budget-number">
                  <Currency value={Math.max(0, budget - used)} />
                </div>
                <p>
                  Remaining of {money(budget)} this {policy.budgetPeriod}
                </p>
              </div>
            </div>
          ) : (
            <p className="notice">
              {state.status === "loading"
                ? "Reading the policy."
                : state.status === "error"
                  ? "The policy could not be read, so the budget is not known here."
                  : state.status === "none"
                    ? approvalRule(state)
                    : "No budget is set. An owner can set one in Settings."}
            </p>
          )}
          <div className="ws-breakdown">
            {groups.map(([Icon, label, items, to, tone]) => (
              <a href={"/dashboard/" + to} key={label} data-color={tone}>
                <Icon size={16} />
                <span>{label}</span>
                <small>{items.length}</small>
                <strong>
                  {money(items.reduce((t, x) => t + (x.amount ?? Number(x.totalUsd ?? 0)), 0))}
                </strong>
              </a>
            ))}
          </div>
          <p className="ws-budget-caption">
            Counted from the {cards.length} most recent orders shown here. The API enforces the
            budget on every order.
          </p>
        </section>
      </div>
      <nav aria-label="Workspace shortcuts" className="ws-shortcuts">
        {[
          [FileSpreadsheet, "Bulk payouts", "bulk"],
          [ShieldCheck, "Review approvals", "approvals"],
          [Code2, "API and webhooks", "developers"],
        ].map(([Icon, t, key]) => (
          <a href={"/dashboard/" + key} key={key}>
            <Icon size={17} />
            {t}
            <ArrowRight size={15} />
          </a>
        ))}
      </nav>
    </>
  );
}

// ---------------------------------------------------------------- cards

const FILTERS = ["All", ...new Set(Object.values(STATUS).map((x) => x[0]))];

function CardsScreen({ cards, searchStr }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState(() => {
    const s = new URLSearchParams(searchStr).get("status");
    return FILTERS.includes(s) ? s : "All";
  });
  const filtered = cards.filter(
    (c) =>
      (filter === "All" || statusLabel(c.status) === filter) &&
      `${c.name} ${c.id} ${c.costCenter}`.toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <>
      <div className="workspace-toolbar">
        <label className="search-field">
          <Search size={16} />
          <input
            aria-label="Search payouts"
            placeholder="Search orders, memos, or cost centers"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <select
          aria-label="Filter payout status"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        >
          {FILTERS.map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
        <Button
          subtle
          onClick={() => download("kestrel-orders.csv", toCSV(filtered.map(ledgerRow)), "text/csv")}
        >
          <Download size={14} /> Export
        </Button>
      </div>
      <section className="k-glass dashboard-panel">
        {filtered.length ? (
          <Orders cards={filtered} />
        ) : (
          <Empty title={cards.length ? "No matching payouts" : "No payouts yet"}>
            {cards.length
              ? "Try a different search or status filter."
              : "Create a payout to see it here."}
          </Empty>
        )}
      </section>
    </>
  );
}

// ---------------------------------------------------------------- approvals

function ApprovalCard({ orgId, requestId, canApprove, onDone }) {
  const [req, setReq] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const { isConnected } = useAccount();
  const load = useCallback(() => {
    orgApi.approval(orgId, requestId).then(setReq).catch(setError);
  }, [orgId, requestId]);
  useEffect(load, [load]);
  async function approve(how) {
    setBusy(true);
    setError(null);
    try {
      await orgApi.approve(orgId, requestId, req, how);
      load();
      onDone?.();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  if (!req)
    return (
      <article className="approval-card">
        <div className="approval-who">
          <h3 className="mono">{requestId}</h3>
          {error ? <Problem error={error} /> : <p>Loading…</p>}
        </div>
      </article>
    );
  return (
    <ApprovalDetails req={req} error={error}>
      {req.status === "pending" && (
        <>
          <Button
            subtle
            disabled={!canApprove || busy || !isConnected}
            onClick={() => approve("wallet")}
          >
            Approve with wallet
          </Button>
          <Button disabled={!canApprove || busy} onClick={() => approve("passkey")}>
            Approve with passkey <Check size={14} />
          </Button>
        </>
      )}
      {req.status === "approved" && req.kind === "order" && !req.orderId && (
        <Button
          href={`/checkout?org=${encodeURIComponent(orgId)}&approval=${encodeURIComponent(req.approvalRequestId)}`}
        >
          Pay this order <ArrowRight size={14} />
        </Button>
      )}
    </ApprovalDetails>
  );
}

/** What an approver signs for: the card or batch, the amount, and the wallet that will pay. */
export function ApprovalDetails({ req, error, children }) {
  const s = req.summary || {};
  return (
    <article className="approval-card">
      <div className="review-icon">
        {req.kind === "batch" ? <FileSpreadsheet size={19} /> : <CreditCard size={19} />}
      </div>
      <div className="approval-who">
        <h3>{req.kind === "batch" ? "Bulk batch" : productLabel(s.productId) || "Payout"}</h3>
        <p>
          {req.approvals.length} of {req.threshold} approvals · {req.status}
          {s.memo ? " · " + s.memo : ""}
          {s.costCenter ? " · " + s.costCenter : ""}
        </p>
        <p>
          Paying wallet:{" "}
          {s.buyer ? (
            <Address value={s.buyer} />
          ) : req.kind === "batch" ? (
            "chosen when the batch is paid"
          ) : (
            "not given"
          )}
        </p>
        <p className="mono">{req.approvalRequestId}</p>
        <Problem error={error} />
      </div>
      <div className="review-total">
        {money(microsToUsd(req.totalMicros))}
        <small>Expires {new Date(req.expiresAt).toLocaleString()}</small>
      </div>
      <div className="approval-actions">{children}</div>
    </article>
  );
}

export function ApprovalsScreen({
  orgId,
  role,
  canApprove,
  policy: state,
  searchStr,
  reload,
  reloadPolicy,
}) {
  const policy = state.policy;
  const [open, setOpen] = useState([]);
  const [error, setError] = useState(null);
  const [lookup, setLookup] = useState(() => new URLSearchParams(searchStr).get("request") || "");
  const [opened, setOpened] = useState(() => new URLSearchParams(searchStr).get("request") || "");
  const load = useCallback(() => {
    orgApi
      .openApprovals(orgId)
      .then((r) => {
        setOpen(r.approvals);
        setError(null);
      })
      .catch(setError);
  }, [orgId]);
  useEffect(load, [load]);
  const pending = open.filter((r) => r.status === "pending");
  const ids = open.map((r) => r.approvalRequestId);
  if (opened && !ids.includes(opened)) ids.unshift(opened);
  return (
    <div className="approval-desk">
      <div className="approval-summary">
        <section className="ws-panel pending-value">
          <h2>
            <Clock3 size={17} />
            Awaiting approval
          </h2>
          <div className="ws-total">
            {money(pending.reduce((t, r) => t + microsToUsd(r.totalMicros), 0))}
          </div>
          <p>
            {pending.length} {pending.length === 1 ? "request" : "requests"} waiting for approvers
          </p>
        </section>
        <section className="ws-panel approval-rule">
          <div className="ws-panel-title">
            <h2>
              <ShieldCheck size={17} />
              Approval rule
            </h2>
            <a href="/dashboard/settings" className="text-link">
              {role === "owner" ? "Edit policy" : "View policy"} <ArrowUpRight size={14} />
            </a>
          </div>
          <div className="ws-total">
            {policy?.approvalThreshold && policy.approvalAboveUsd
              ? money(Number(policy.approvalAboveUsd))
              : "—"}
          </div>
          <p role={state.status === "error" ? "alert" : undefined}>{approvalRule(state)}</p>
          {state.status === "error" && (
            <Button subtle onClick={reloadPolicy}>
              Try again
            </Button>
          )}
        </section>
      </div>
      <section className="ws-panel approval-queue">
        <div className="ws-panel-title">
          <h2>
            Requests <span>{ids.length}</span>
          </h2>
        </div>
        <form
          className="lookup-form"
          onSubmit={(e) => {
            e.preventDefault();
            setOpened(lookup.trim());
          }}
        >
          <Field label="Open an approval request by id">
            <input
              className="mono"
              value={lookup}
              onChange={(e) => setLookup(e.target.value)}
              placeholder="apr_…"
            />
          </Field>
          <Button type="submit" subtle>
            Open <Search size={14} />
          </Button>
        </form>
        {ids.map((id) => (
          <ApprovalCard
            key={id}
            orgId={orgId}
            requestId={id}
            canApprove={canApprove}
            onDone={() => {
              load();
              reload();
            }}
          />
        ))}
        <Problem error={error} />
        {!ids.length && !error && (
          <div className="empty-queue">
            <CheckCheck size={23} />
            <h3>You’re all caught up.</h3>
            <p>
              Payouts and batches appear here while they wait for approval, and until they are paid.
            </p>
          </div>
        )}
        <div className="review-note">
          <ShieldCheck size={16} />
          <span>
            Owners and approvers sign each approval with their own passkey or wallet. Approval does
            not pay; the buyer pays after it.
          </span>
        </div>
      </section>
    </div>
  );
}

// ---------------------------------------------------------------- ledger

export function ledgerRow(c) {
  const o = c.raw;
  return {
    orderId: o.orderId,
    status: o.status,
    product: o.productId,
    faceValueUsd: c.amount.toFixed(2),
    totalPaidUsd: c.total.toFixed(2),
    payWith: o.payWith,
    network: "Robinhood Chain",
    memo: o.memo ?? "",
    costCenter: o.costCenter ?? "",
    approvalRequestId: o.approvalRequestId ?? "",
    created: o.createdAt,
  };
}

function LedgerScreen({ orgId, cards }) {
  const [events, setEvents] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    orgApi
      .audit(orgId, 50)
      .then((r) => setEvents(r.events))
      .catch(setError);
  }, [orgId]);
  const rows = cards.map(ledgerRow);
  return (
    <>
      <div className="workspace-toolbar">
        <p className="notice">
          Every order of this organization, newest first. Face value and the total paid, load
          payments included, are in USD.
        </p>
        <Button subtle onClick={() => download("kestrel-ledger.csv", toCSV(rows), "text/csv")}>
          <Download size={14} /> CSV
        </Button>
        <Button
          subtle
          onClick={() =>
            download("kestrel-ledger.json", JSON.stringify(rows, null, 2), "application/json")
          }
        >
          JSON
        </Button>
      </div>
      <section className="k-glass dashboard-panel">
        <div className="panel-heading">
          <h2>Payout ledger</h2>
          <Badge>{rows.length} records</Badge>
        </div>
        {cards.length ? (
          <Orders cards={cards} />
        ) : (
          <Empty title="No orders yet">Paid orders appear here.</Empty>
        )}
      </section>
      <section className="k-glass dashboard-panel event-panel">
        <div className="panel-heading">
          <h2>Audit log</h2>
          <Badge>Signed actions</Badge>
        </div>
        <Problem error={error} />
        {events?.length === 0 && <p className="notice">No recorded actions yet.</p>}
        {(events || []).map((x) => (
          <div className="event-row" key={x.id}>
            <span className="status-dot" />
            <span>
              {x.action}
              {x.proof ? " · confirmed by " + x.proof.split(":")[0] : ""}
            </span>
            <time>{new Date(x.at).toLocaleString()}</time>
          </div>
        ))}
      </section>
    </>
  );
}

// ---------------------------------------------------------------- team

function TeamScreen({ orgId, owner, confirm, setNotice, principal }) {
  const [members, setMembers] = useState([]);
  const [error, setError] = useState(null);
  const [adding, setAdding] = useState(false);
  const [invite, setInvite] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    orgApi
      .members(orgId)
      .then((r) => setMembers(r.members))
      .catch(setError);
  }, [orgId]);
  useEffect(load, [load]);
  const mine = (m) =>
    m.credentials.some((c) => c.id.toLowerCase() === principal?.id?.toLowerCase());
  async function act(fn, text) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setNotice(text);
      load();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="panel-heading">
        <p className="notice">
          Members sign in with their own passkey or wallet. Owner changes are confirmed with yours.
        </p>
        <Button disabled={!owner} onClick={() => setAdding(true)}>
          <Plus size={15} /> Invite member
        </Button>
      </div>
      <Problem error={error} />
      <section className="k-glass dashboard-panel">
        <div className="team-list">
          {members.map((m) => (
            <div className="team-member" key={m.memberId}>
              <span className="avatar">{(m.label || m.role).slice(0, 2).toUpperCase()}</span>
              <div>
                <h3>
                  {m.label || ROLE_LABEL[m.role] || m.role}
                  {mine(m) ? " (you)" : ""}
                </h3>
                <p>
                  {m.status === "invited"
                    ? "Invited, not joined yet"
                    : m.credentials
                        .map((c) =>
                          c.kind === "wallet" ? c.id.slice(0, 6) + "…" + c.id.slice(-4) : "Passkey",
                        )
                        .join(", ")}
                </p>
              </div>
              {m.role === "api" ? (
                <Badge>API key</Badge>
              ) : (
                <select
                  aria-label={`Role for ${m.label || m.memberId}`}
                  value={m.role}
                  disabled={!owner || busy || mine(m)}
                  onChange={(e) => {
                    const role = e.target.value;
                    void act(async () => {
                      const body = await confirm("set-role", m.memberId, { role });
                      await orgApi.setRole(orgId, m.memberId, body);
                    }, "Member role updated");
                  }}
                >
                  {["owner", "approver", "buyer", "viewer"].map((x) => (
                    <option key={x} value={x}>
                      {ROLE_LABEL[x]}
                    </option>
                  ))}
                </select>
              )}
              {owner && !mine(m) && m.role !== "api" && (
                <Button
                  subtle
                  disabled={busy}
                  onClick={() =>
                    act(async () => {
                      const body = await confirm("remove-member", m.memberId, {});
                      await orgApi.removeMember(orgId, m.memberId, body);
                    }, "Member removed")
                  }
                >
                  Remove
                </Button>
              )}
            </div>
          ))}
        </div>
      </section>
      <div className="quick-grid">
        {[
          ["Owner", "Manage the organization, members, policy, and integrations."],
          ["Approver", "Review requests and route approved orders to funding."],
          ["Buyer", "Prepare payouts and batches within the organization’s policy."],
          ["Viewer", "Read order records and export the organization’s ledger."],
        ].map(([t, p]) => (
          <div className="k-glass quick-card" key={t}>
            <h3>{t}</h3>
            <p>{p}</p>
          </div>
        ))}
      </div>
      {adding && (
        <Dialog title="Invite a member" onClose={() => setAdding(false)}>
          <form
            className="k-form"
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              const wallet = String(fd.get("wallet") || "").trim();
              const body = {
                role: fd.get("role"),
                label: String(fd.get("label") || "").trim(),
                ...(wallet ? { wallet } : {}),
              };
              void act(async () => {
                const r = await orgApi.addMember(orgId, await confirm("add-member", null, body));
                setAdding(false);
                setInvite(r);
              }, "Member invited");
            }}
          >
            <Field label="Name or label">
              <input name="label" maxLength={80} placeholder="Finance lead" />
            </Field>
            <Field label="Role">
              <select name="role" defaultValue="buyer">
                {["buyer", "approver", "viewer", "owner"].map((x) => (
                  <option key={x} value={x}>
                    {ROLE_LABEL[x]}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Wallet address (optional: only this wallet can then join)">
              <input
                name="wallet"
                className="mono"
                placeholder="0x…"
                pattern="^0x[0-9a-fA-F]{40}$"
              />
            </Field>
            <Problem error={error} />
            <div className="form-actions">
              <Button subtle type="button" onClick={() => setAdding(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? "Confirm with your passkey or wallet…" : "Create invite"}
              </Button>
            </div>
          </form>
        </Dialog>
      )}
      {invite && (
        <Dialog title="Send this invite code" onClose={() => setInvite(null)}>
          <p className="notice">
            Kestrel does not email invites. Send this code to the new member yourself. They open the
            workspace, choose “I have an invite” and confirm with a passkey or wallet.
            {invite.inviteExpiresAt
              ? ` It expires ${new Date(invite.inviteExpiresAt).toLocaleString()}.`
              : ""}
          </p>
          <pre className="code-block secret ws-secret">{invite.inviteCode}</pre>
          <div className="form-actions">
            <CopyButton value={invite.inviteCode} />
            <Button onClick={() => setInvite(null)}>Done</Button>
          </div>
        </Dialog>
      )}
    </>
  );
}

// ---------------------------------------------------------------- developers

function DevelopersScreen({ orgId, owner, confirm, setNotice }) {
  const [keys, setKeys] = useState([]);
  const [hooks, setHooks] = useState([]);
  const [error, setError] = useState(null);
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState(null);
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState(["card.delivered", "card.failed", "batch.completed"]);
  const load = useCallback(() => {
    if (!owner) return;
    orgApi
      .apiKeys(orgId)
      .then((r) => setKeys(r.keys))
      .catch(setError);
    orgApi
      .webhooks(orgId)
      .then((r) => setHooks(r.webhooks))
      .catch(setError);
  }, [orgId, owner]);
  useEffect(load, [load]);
  async function act(fn, text) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setNotice(text);
      load();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  if (!owner)
    return (
      <section className="k-glass dashboard-panel">
        <Empty title="Owners manage integrations.">
          API keys and webhooks are created and revoked by an owner of this organization.
        </Empty>
      </section>
    );
  return (
    <>
      <Problem error={error} />
      <section className="k-glass dashboard-panel">
        <div className="panel-heading">
          <div>
            <h2>API keys</h2>
            <p>Each key is shown once. Kestrel keeps only its prefix and a hash.</p>
          </div>
          <Button disabled={busy} onClick={() => setCreating(true)}>
            <Plus size={14} /> Create key
          </Button>
        </div>
        {keys.length ? (
          keys.map((k) => (
            <div className="api-key-row" key={k.keyId}>
              <Code2 size={18} />
              <div>
                <h3>{k.name}</h3>
                <code>{k.prefix}••••••••</code>
                <small>{k.scopes.join(", ")}</small>
              </div>
              <Badge>
                {k.revokedAt
                  ? "Revoked"
                  : k.lastUsedAt
                    ? "Used " + new Date(k.lastUsedAt).toLocaleDateString()
                    : "Active"}
              </Badge>
              <Button
                subtle
                disabled={busy || !!k.revokedAt}
                onClick={() =>
                  act(async () => {
                    await orgApi.revokeKey(
                      orgId,
                      k.keyId,
                      await confirm("revoke-api-key", k.keyId, {}),
                    );
                  }, "API key revoked")
                }
              >
                Revoke
              </Button>
            </div>
          ))
        ) : (
          <Empty title="No API keys yet.">
            Create a key to call the Kestrel API from your own systems.
          </Empty>
        )}
      </section>
      <section className="k-glass dashboard-panel">
        <div className="panel-heading">
          <div>
            <h2>Webhook endpoints</h2>
            <p>Signed events, retried on failure. The signing secret is shown once.</p>
          </div>
        </div>
        {hooks.map((h) => (
          <div className="api-key-row" key={h.webhookId}>
            <Code2 size={18} />
            <div>
              <h3 className="mono">{h.url}</h3>
              <small>{h.events.join(", ")}</small>
            </div>
            <Badge>{h.active ? "Active" : "Disabled"}</Badge>
            <Button
              subtle
              disabled={busy || !h.active}
              onClick={() =>
                act(async () => {
                  const r = await orgApi.rotateWebhook(
                    orgId,
                    h.webhookId,
                    await confirm("manage-webhook", "rotate:" + h.webhookId, {}),
                  );
                  setSecret({ title: "New signing secret", value: r.secret, notice: r.notice });
                }, "Signing secret rotated")
              }
            >
              Rotate secret
            </Button>
            <Button
              subtle
              disabled={busy || !h.active}
              onClick={() =>
                act(async () => {
                  await orgApi.disableWebhook(
                    orgId,
                    h.webhookId,
                    await confirm("manage-webhook", "disable:" + h.webhookId, {}),
                  );
                }, "Webhook disabled")
              }
            >
              Disable
            </Button>
          </div>
        ))}
        <form
          className="webhook-form"
          onSubmit={(e) => {
            e.preventDefault();
            let ok = false;
            try {
              ok = new URL(url).protocol === "https:";
            } catch {}
            if (!ok) return setError(new Error("Enter a valid HTTPS endpoint."));
            if (!events.length) return setError(new Error("Choose at least one event."));
            void act(async () => {
              const r = await orgApi.createWebhook(
                orgId,
                await confirm("manage-webhook", "create", { url, events }),
              );
              setUrl("");
              setSecret({ title: "Webhook signing secret", value: r.secret, notice: r.notice });
            }, "Webhook endpoint added");
          }}
        >
          <Field label="Endpoint URL">
            <input
              type="url"
              required
              placeholder="https://your-app.example/webhooks/kestrel"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </Field>
          <Button type="submit" disabled={busy}>
            Add endpoint
          </Button>
        </form>
        <div className="ws-scopes" role="group" aria-label="Events">
          {WEBHOOK_EVENTS.map((ev) => (
            <label key={ev}>
              <input
                type="checkbox"
                checked={events.includes(ev)}
                onChange={(e) =>
                  setEvents((x) => (e.target.checked ? [...x, ev] : x.filter((y) => y !== ev)))
                }
              />
              <code>{ev}</code>
            </label>
          ))}
        </div>
      </section>
      <div className="policy-summary k-glass">
        <Code2 size={22} />
        <div>
          <h3>Building the integration?</h3>
          <p>Read the API reference and the webhook signature check.</p>
        </div>
        <Button href="/developers" subtle>
          Open documentation <ArrowUpRight size={15} />
        </Button>
      </div>
      {creating && (
        <Dialog title="Create an API key" onClose={() => setCreating(false)}>
          <form
            className="k-form"
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              const scopes = API_SCOPES.filter((s) => fd.get(s));
              if (!scopes.length) return setError(new Error("Choose at least one scope."));
              const body = { name: String(fd.get("name")).trim(), scopes };
              void act(async () => {
                const r = await orgApi.createKey(
                  orgId,
                  await confirm("create-api-key", null, body),
                );
                setCreating(false);
                setSecret({ title: "Copy your API key", value: r.key, notice: r.notice });
              }, "API key created");
            }}
          >
            <Field label="Key name">
              <input name="name" required maxLength={64} placeholder="Payroll integration" />
            </Field>
            <div className="ws-scopes" role="group" aria-label="Scopes">
              {API_SCOPES.map((s) => (
                <label key={s}>
                  <input type="checkbox" name={s} defaultChecked={s === "orders:read"} />
                  <code>{s}</code>
                </label>
              ))}
            </div>
            <Problem error={error} />
            <div className="form-actions">
              <Button type="submit" disabled={busy}>
                {busy ? "Confirm with your passkey or wallet…" : "Create key"}
              </Button>
            </div>
          </form>
        </Dialog>
      )}
      {secret && (
        <Dialog title={secret.title} onClose={() => setSecret(null)}>
          <p className="notice">{secret.notice}</p>
          <pre className="code-block secret ws-secret">{secret.value}</pre>
          <div className="form-actions">
            <CopyButton value={secret.value} />
            <Button onClick={() => setSecret(null)}>I’ve copied it</Button>
          </div>
        </Dialog>
      )}
    </>
  );
}

// ---------------------------------------------------------------- settings

const USD = /^\d{1,9}(\.\d{1,2})?$/;

/** The products or regions the policy allows. The form does not edit them; a save sends them back unchanged. */
function Allowed({ label, any, values }) {
  return (
    <div>
      <span>{label}</span>
      <strong>{values ? values.join(", ") || "None" : any}</strong>
    </div>
  );
}

export function SettingsScreen({
  orgId,
  owner,
  confirm,
  setNotice,
  policy: state,
  reload,
  reloadPolicy,
  onSignOut,
}) {
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const known = state.status === "ready" || state.status === "none";
  const stale = error?.status === 409;
  const p = state.policy || {};
  return (
    <>
      <section className="k-glass dashboard-panel">
        <div className="panel-heading">
          <div>
            <h2>Spend policy</h2>
            <p>The API checks every order and batch against it.</p>
          </div>
          <Badge>Organization controls</Badge>
        </div>
        {state.status === "loading" && <p className="notice">Reading the policy.</p>}
        {state.status === "error" && (
          <>
            <p className="form-error" role="alert">
              The current policy could not be read, so it cannot be changed now.{" "}
              {errorText(state.error)}
            </p>
            <div className="form-actions">
              <Button subtle onClick={reloadPolicy}>
                Try again
              </Button>
            </div>
          </>
        )}
        {state.status === "none" && (
          <p className="notice">
            No policy is set. The API refuses every order until an owner saves one.
          </p>
        )}
        {known && (
          <form
            className="k-form"
            key={p.version ?? "none"}
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              const usd = (k) => {
                const v = String(fd.get(k) || "").trim();
                return v === "" ? null : v;
              };
              const body = policyBody(state, {
                maxPerCardUsd: usd("cap"),
                budgetPeriod: fd.get("period") || null,
                budgetUsd: usd("budget"),
                approvalThreshold: Number(fd.get("approvers") || 0),
                approvalAboveUsd: usd("above"),
                memoRequired: fd.get("memo") === "on",
                costCenterRequired: fd.get("cc") === "on",
              });
              for (const k of ["maxPerCardUsd", "budgetUsd", "approvalAboveUsd"])
                if (body[k] !== null && !USD.test(body[k]))
                  return setError(new Error("Amounts are USD with up to two decimals."));
              if ((body.budgetUsd === null) !== (body.budgetPeriod === null))
                return setError(new Error("A budget needs both an amount and a period."));
              setBusy(true);
              setError(null);
              confirm("set-policy", null, body)
                .then((b) => orgApi.setPolicy(orgId, b))
                .then(() => {
                  setNotice("Spend policy saved");
                  reload();
                })
                .catch(setError)
                .finally(() => setBusy(false));
            }}
          >
            <div className="field-grid">
              <Field label="Per-card cap (USD)">
                <input
                  name="cap"
                  inputMode="decimal"
                  defaultValue={p.maxPerCardUsd ?? ""}
                  disabled={!owner}
                />
              </Field>
              <Field label="Budget (USD)">
                <input
                  name="budget"
                  inputMode="decimal"
                  defaultValue={p.budgetUsd ?? ""}
                  disabled={!owner}
                />
              </Field>
              <Field label="Budget period">
                <select name="period" defaultValue={p.budgetPeriod ?? ""} disabled={!owner}>
                  <option value="">No budget</option>
                  <option value="day">Day</option>
                  <option value="week">Week</option>
                  <option value="month">Month</option>
                </select>
              </Field>
            </div>
            <div className="field-grid">
              <Field label="Approvals needed">
                <input
                  name="approvers"
                  type="number"
                  min="0"
                  max="20"
                  defaultValue={p.approvalThreshold ?? 0}
                  disabled={!owner}
                />
              </Field>
              <Field label="Approval above (USD)">
                <input
                  name="above"
                  inputMode="decimal"
                  defaultValue={p.approvalAboveUsd ?? ""}
                  disabled={!owner}
                />
              </Field>
            </div>
            <label className="check-label">
              <input
                type="checkbox"
                name="memo"
                defaultChecked={!!p.memoRequired}
                disabled={!owner}
              />{" "}
              Memo required on every order
            </label>
            <label className="check-label">
              <input
                type="checkbox"
                name="cc"
                defaultChecked={!!p.costCenterRequired}
                disabled={!owner}
              />{" "}
              Cost center required on every order
            </label>
            <div className="detail-list">
              <Allowed
                label="Allowed card products"
                any="Any product"
                values={p.allowedProducts?.map(productLabel)}
              />
              <Allowed label="Allowed card regions" any="Any region" values={p.allowedRegions} />
            </div>
            <p className="notice">
              Allowed products and regions are shown here but not edited. Saving keeps them as they
              are.
            </p>
            <Problem error={error} />
            <div className="form-actions">
              {stale && (
                <Button
                  type="button"
                  subtle
                  onClick={() => {
                    setError(null);
                    void reloadPolicy();
                  }}
                >
                  Load the current policy
                </Button>
              )}
              <Button type="submit" disabled={!owner || busy}>
                {busy ? "Confirm with your passkey or wallet…" : "Save policy"}
              </Button>
            </div>
          </form>
        )}
      </section>
      <section className="k-glass dashboard-panel">
        <div className="panel-heading">
          <div>
            <h2>Session</h2>
            <p>This tab keeps your session until you sign out or it expires.</p>
          </div>
        </div>
        <div className="form-actions">
          <Button subtle onClick={onSignOut}>
            Sign out
          </Button>
          <Button
            subtle
            onClick={() =>
              auth
                .revokeAll()
                .catch(() => undefined)
                .finally(() => location.assign("/dashboard"))
            }
          >
            Sign out everywhere
          </Button>
        </div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------- support

function SupportScreen() {
  const [q, setQ] = useState("");
  const valid = /^ord_[0-9a-f]{32}$/.test(q.trim());
  return (
    <>
      <section className="k-glass dashboard-panel">
        <div className="panel-heading">
          <div>
            <h2>Find a payout</h2>
            <p>Open an order by its ID to see its status and next step.</p>
          </div>
          <LifeBuoy size={24} />
        </div>
        <form
          className="lookup-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) location.assign("/order/" + q.trim());
          }}
        >
          <Field label="Order ID">
            <input required value={q} onChange={(e) => setQ(e.target.value)} placeholder="ord_…" />
          </Field>
          <Button type="submit" disabled={!valid}>
            Find payout <Search size={14} />
          </Button>
        </form>
      </section>
      <div className="quick-grid">
        {[
          [
            "Delivered cards",
            "Card usage questions follow the issuer’s program.",
            "/blog/provider-and-issuer",
          ],
          [
            "Pending or failed orders",
            "Review the order status. Refunds for unfulfilled paid orders go to the paying wallet in USDG on Robinhood Chain.",
            "/blog/first-payout",
          ],
          [
            "Product rules",
            "Check region, limits, expiry, permitted uses, and mobile wallet support before payment.",
            "/blog/card-rules",
          ],
        ].map(([t, p, h]) => (
          <a className="k-glass quick-card" key={t} href={h}>
            <h3>{t}</h3>
            <p>{p}</p>
            <ArrowUpRight size={16} />
          </a>
        ))}
      </div>
    </>
  );
}
