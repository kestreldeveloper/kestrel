import { useLocation } from "@tanstack/react-router";
import { Approvals } from "./Approvals.jsx";
import "./workspace.css";
import { Navigation, Overview, PageTitle } from "./Overview.jsx";
import React, { useState, useEffect, useLayoutEffect } from "react";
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
  Plus,
  Download,
  Search,
  ChevronRight,
  X,
  Menu,
  Clock,
  Mail,
  Copy,
  RefreshCw,
  Check,
  ShieldCheck,
} from "lucide-react";
import {
  Brand,
  Mark,
  Button,
  Badge,
  Dialog,
  PaymentCard,
  CopyButton,
  download,
} from "./components.jsx";
import {
  STORAGE_KEY,
  initialWorkspace,
  readWorkspace,
  money,
  id,
  event,
  reservedTotal,
  validatePayout,
  parseCSV,
  sampleCSV,
  ledgerRows,
  toCSV,
  catalog,
} from "./workspace.js";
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
  settings: "Set the budget, per-card cap and approval threshold for this sandbox.",
  support: "Find a payout and understand its next step.",
};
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
  const tone = {
    Delivered: "green",
    "Pending approval": "amber",
    "Awaiting funds": "blue",
    Failed: "red",
  }[status];
  return (
    <span className="status-tag" data-color={tone}>
      <span className="status-dot" />
      {status}
    </span>
  );
}
function Orders({ cards, onOpen }) {
  return (
    <div className="table-scroll">
      <table className="k-table">
        <thead>
          <tr>
            <th>Recipient</th>
            <th>Amount</th>
            <th>Status</th>
            <th>Cost center</th>
            <th>Order</th>
          </tr>
        </thead>
        <tbody>
          {cards.map((c) => (
            <tr key={c.id}>
              <td>
                <button className="recipient-button" onClick={() => onOpen(c.id)}>
                  <span className="avatar">
                    {c.name
                      .split(" ")
                      .map((x) => x[0])
                      .join("")
                      .slice(0, 2)}
                  </span>
                  <span>
                    {c.name}
                    <small>{c.email}</small>
                  </span>
                </button>
              </td>
              <td className="mono">{money(c.amount)}</td>
              <td>
                <Status status={c.status} />
              </td>
              <td>{c.costCenter}</td>
              <td>
                <button className="order-link mono" onClick={() => onOpen(c.id)}>
                  {c.id.replace("ord_", "")} <ArrowUpRight size={13} />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
function readFilter(search) {
  const status = new URLSearchParams(search).get("status");
  return [
    "Awaiting funds",
    "Failed",
    "Delivered",
    "Pending approval",
    "Refunded",
    "Cancelled",
    "Rejected",
  ].includes(status)
    ? status
    : "All";
}
const collapseKey = "kestrel.sidebar.compact";

export default function Dashboard() {
  const { pathname, searchStr } = useLocation();
  const [compact, setCompact] = useState(() => {
    try {
      return localStorage.getItem(collapseKey) === "1";
    } catch {
      return false;
    }
  });
  function toggleCompact() {
    try {
      localStorage.setItem(collapseKey, compact ? "0" : "1");
    } catch {}
    setCompact(!compact);
  }
  const part = pathname.split("/")[2] || "overview";
  const route = routes.some((x) => x[0] === part) ? part : "overview";
  const [state, setState] = useState(readWorkspace);
  const [menu, setMenu] = useState(false);
  const [notice, setNotice] = useState("");
  const [modal, setModal] = useState(null);
  const [selected, setSelected] = useState(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState(() => readFilter(searchStr));
  const [role, setRole] = useState("Owner");
  // Keep the workspace and role mounted while clearing page-specific controls.
  useLayoutEffect(() => {
    setFilter(readFilter(searchStr));
    setQuery("");
    setMenu(false);
    setModal(null);
    setSelected(null);
    setNotice("");
  }, [pathname, searchStr]);
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      setNotice("This browser cannot save workspace changes. They will last only for this page.");
    }
  }, [state]);
  useEffect(() => {
    if (!menu) return;
    const previous = document.activeElement;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const panel = document.querySelector(".workspace-sidebar");
    const focusable = () => [
      ...panel.querySelectorAll("a,button:not([disabled]),select:not([disabled])"),
    ];
    focusable()[0]?.focus();
    const key = (e) => {
      if (e.key === "Escape") {
        setMenu(false);
        return;
      }
      if (e.key === "Tab") {
        const nodes = focusable();
        if (e.shiftKey && document.activeElement === nodes[0]) {
          e.preventDefault();
          nodes.at(-1)?.focus();
        } else if (!e.shiftKey && document.activeElement === nodes.at(-1)) {
          e.preventDefault();
          nodes[0]?.focus();
        }
      }
    };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      document.body.style.overflow = overflow;
      previous?.focus();
    };
  }, [menu]);
  const update = (fn, text) => {
    setState((s) => {
      const n = fn(s);
      return { ...n, events: [event(text), ...s.events].slice(0, 100) };
    });
    setNotice(text + " · sandbox only");
  };
  const card = state.cards.find((x) => x.id === selected);
  const pending = state.cards.filter((c) => c.status === "Pending approval");
  const filtered = state.cards.filter(
    (c) =>
      (filter === "All" || c.status === filter) &&
      `${c.name} ${c.email} ${c.id} ${c.costCenter}`.toLowerCase().includes(query.toLowerCase()),
  );
  const title = routes.find((x) => x[0] === route)[1];
  const canBuy = ["Owner", "Buyer"].includes(role);
  const canApprove = ["Owner", "Approver"].includes(role);
  const changeStatus = (cardId, status, text) =>
    update((s) => {
      const target = s.cards.find((c) => c.id === cardId);
      const release =
        target?.poolId &&
        ["Rejected", "Cancelled"].includes(status) &&
        !["Rejected", "Cancelled", "Refunded"].includes(target.status);
      return {
        ...s,
        cards: s.cards.map((c) =>
          c.id === cardId
            ? {
                ...c,
                status,
                last4:
                  status === "Delivered"
                    ? String(Math.floor(1000 + Math.random() * 9000))
                    : c.last4,
              }
            : c,
        ),
        pools: release
          ? s.pools.map((p) => (p.id === target.poolId ? { ...p, available: p.available + 1 } : p))
          : s.pools,
      };
    }, text);
  function makeCards(items, { batchName, partial = false, poolId } = {}) {
    let err = "";
    for (const item of items) {
      err = validatePayout(item, state.policy);
      if (err) {
        setNotice(err);
        return false;
      }
    }
    if (
      reservedTotal(state.cards) + items.reduce((t, x) => t + Number(x.amount), 0) >
      state.policy.budget
    ) {
      setNotice("The total exceeds your remaining workspace budget.");
      return false;
    }
    const pool = state.pools.find((p) => p.id === poolId);
    if (poolId && (!pool || pool.available < items.length)) {
      setNotice("This pool has insufficient inventory.");
      return false;
    }
    const batchId = batchName ? id("batch") : null;
    const requiresApproval =
      items.reduce((t, x) => t + Number(x.amount), 0) >= state.policy.threshold;
    const cards = items.map((x, i) => ({
      ...x,
      id: id("ord"),
      amount: Number(x.amount),
      status: requiresApproval
        ? "Pending approval"
        : partial && i === items.length - 1
          ? "Failed"
          : "Delivered",
      last4: requiresApproval ? "" : String(Math.floor(1000 + Math.random() * 9000)),
      variant: i % 3,
      batchId,
      poolId,
      created: new Date().toISOString(),
    }));
    update(
      (s) => ({
        ...s,
        cards: [...cards, ...s.cards],
        batches: batchId
          ? [
              {
                id: batchId,
                name: batchName,
                created: new Date().toISOString(),
                count: cards.length,
                partial,
              },
              ...s.batches,
            ]
          : s.batches,
        pools: s.pools.map((p) =>
          p.id === poolId ? { ...p, available: p.available - items.length } : p,
        ),
      }),
      requiresApproval
        ? "Sample request routed for approval"
        : "Sample payment confirmed and fulfilment simulated",
    );
    return true;
  }
  const open = (c) => setSelected(c);
  return (
    <div className={"workspace" + (compact ? " ws-compact" : "")}>
      <div className="workspace-main">
        <Navigation
          compact={compact}
          toggleCompact={toggleCompact}
          state={state}
          role={role}
          setRole={setRole}
          menu={menu}
          setMenu={setMenu}
          route={route}
          routes={routes}
          pending={pending}
          setModal={setModal}
          setNotice={setNotice}
          open={open}
          blocked={!!(modal || card)}
        />
        <main className="workspace-content" key={route} data-page={route}>
          <PageTitle
            title={title}
            route={route}
            description={descriptions[route]}
            canBuy={canBuy}
            setModal={setModal}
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
          {route === "overview" && (
            <Overview state={state} pending={pending} open={open} Orders={Orders} />
          )}
          {route === "cards" && (
            <>
              <div className="workspace-toolbar">
                <label className="search-field">
                  <Search size={16} />
                  <input
                    aria-label="Search payouts"
                    placeholder="Search recipients, orders, or cost centers"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </label>
                <select
                  aria-label="Filter payout status"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                >
                  {[
                    "All",
                    "Delivered",
                    "Pending approval",
                    "Awaiting funds",
                    "Failed",
                    "Refunded",
                    "Rejected",
                    "Cancelled",
                  ].map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
                <Button
                  subtle
                  onClick={() => download("kestrel-orders.csv", toCSV(filtered), "text/csv")}
                >
                  <Download size={14} /> Export
                </Button>
              </div>
              <div className="workspace-card-grid">
                {filtered.map((c) => (
                  <button className="workspace-card-item" key={c.id} onClick={() => open(c.id)}>
                    <PaymentCard
                      name={c.name.toUpperCase()}
                      amount={c.amount}
                      variant={c.variant}
                      last4={c.last4}
                    />
                    <div>
                      <span>
                        <b>{c.name}</b>
                        <small>{c.costCenter}</small>
                      </span>
                      <Status status={c.status} />
                    </div>
                  </button>
                ))}
              </div>
              {!filtered.length && (
                <Empty title="No matching payouts">
                  Try a different recipient or status filter.
                </Empty>
              )}
            </>
          )}
          {route === "bulk" && (
            <Bulk
              state={state}
              canBuy={canBuy}
              makeCards={makeCards}
              onOpen={open}
              changeStatus={changeStatus}
              update={update}
              setNotice={setNotice}
            />
          )}
          {route === "approvals" && (
            <Approvals
              state={state}
              role={role}
              pending={pending}
              canApprove={canApprove}
              changeStatus={changeStatus}
              update={update}
              open={open}
            />
          )}
          {route === "pools" && (
            <>
              <div className="panel-heading">
                <p className="notice">
                  Phase 2 preview. Card pools require provider support and are unavailable at
                  launch.
                </p>
                <Button disabled={!canBuy} onClick={() => setModal({ type: "pool" })}>
                  <Plus size={15} /> New pool
                </Button>
              </div>
              <div className="pools-grid">
                {state.pools.map((p, i) => (
                  <article className="k-glass pool-card" key={p.id}>
                    <div className="panel-heading">
                      <h2>{p.name}</h2>
                      <Badge>Sample inventory</Badge>
                    </div>
                    <PaymentCard name={p.name.toUpperCase()} amount={p.amount} variant={i} />
                    <div className="pool-count">
                      <strong className="mono">{p.available}</strong>
                      <span>
                        Cards available
                        <br />
                        <small>{money(p.amount)} each</small>
                      </span>
                    </div>
                    <div className="pool-actions">
                      <Button
                        subtle
                        disabled={!canBuy}
                        onClick={() =>
                          update(
                            (s) => ({
                              ...s,
                              pools: s.pools.map((x) =>
                                x.id === p.id ? { ...x, available: x.available + 5 } : x,
                              ),
                            }),
                            "Five sample inventory cards added",
                          )
                        }
                      >
                        <Plus size={14} /> Add 5 sample cards
                      </Button>
                      <Button
                        disabled={!canBuy || p.available < 1}
                        onClick={() => setModal({ type: "create", pool: p })}
                      >
                        Assign card <ArrowRight size={14} />
                      </Button>
                    </div>
                  </article>
                ))}
              </div>
            </>
          )}
          {route === "ledger" && (
            <>
              <div className="workspace-toolbar">
                <p className="notice">
                  Delivered and refunded sample orders. Amounts are card face value; no real
                  settlement.
                </p>
                <Button
                  subtle
                  onClick={() =>
                    download("kestrel-ledger.csv", toCSV(ledgerRows(state.cards)), "text/csv")
                  }
                >
                  <Download size={14} /> CSV
                </Button>
                <Button
                  subtle
                  onClick={() =>
                    download(
                      "kestrel-ledger.json",
                      JSON.stringify(ledgerRows(state.cards), null, 2),
                      "application/json",
                    )
                  }
                >
                  JSON
                </Button>
              </div>
              <section className="k-glass dashboard-panel">
                <div className="panel-heading">
                  <h2>Payout ledger</h2>
                  <Badge>{ledgerRows(state.cards).length} records</Badge>
                </div>
                <Orders
                  cards={state.cards.filter((c) => ["Delivered", "Refunded"].includes(c.status))}
                  onOpen={open}
                />
              </section>
              <section className="k-glass dashboard-panel event-panel">
                <div className="panel-heading">
                  <h2>Workspace activity</h2>
                  <Badge>Browser-local</Badge>
                </div>
                {state.events.slice(0, 8).map((x) => (
                  <div className="event-row" key={x.id}>
                    <span className="status-dot" />
                    <span>{x.text}</span>
                    <time>{new Date(x.at).toLocaleString()}</time>
                  </div>
                ))}
              </section>
            </>
          )}
          {route === "team" && (
            <>
              <div className="panel-heading">
                <p className="notice">
                  Four member roles in this sandbox. No invitations are sent.
                </p>
                <Button disabled={role !== "Owner"} onClick={() => setModal({ type: "member" })}>
                  <Plus size={15} /> Add sample member
                </Button>
              </div>
              <section className="k-glass dashboard-panel">
                <div className="team-list">
                  {state.team.map((m) => (
                    <div className="team-member" key={m.id}>
                      <span className="avatar">
                        {m.name
                          .split(" ")
                          .map((x) => x[0])
                          .join("")
                          .slice(0, 2)}
                      </span>
                      <div>
                        <h3>{m.name}</h3>
                        <p>{m.email}</p>
                      </div>
                      <select
                        aria-label={`Role for ${m.name}`}
                        value={m.role}
                        disabled={role !== "Owner" || m.id === "member_1"}
                        onChange={(e) =>
                          update(
                            (s) => ({
                              ...s,
                              team: s.team.map((x) =>
                                x.id === m.id ? { ...x, role: e.target.value } : x,
                              ),
                            }),
                            "Sample member role updated",
                          )
                        }
                      >
                        {["Owner", "Approver", "Buyer", "Viewer"].map((x) => (
                          <option key={x}>{x}</option>
                        ))}
                      </select>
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
            </>
          )}
          {route === "developers" && (
            <Developers state={state} update={update} canManage={role === "Owner"} />
          )}
          {route === "settings" && (
            <Settings
              state={state}
              update={update}
              canManage={role === "Owner"}
              onReset={() => setModal({ type: "reset" })}
            />
          )}
          {route === "support" && <Support state={state} onOpen={open} />}
          <footer className="workspace-footer">
            <span>Kestrel · Sandbox workspace</span>
            <a href="/docs">Documentation</a>
            <a href="/privacy">Privacy</a>
            <a href="/">
              Website <ArrowUpRight size={12} />
            </a>
          </footer>
        </main>
      </div>
      {modal?.type === "create" && (
        <CreatePayout
          policy={state.policy}
          cards={state.cards}
          pool={modal.pool}
          onClose={() => setModal(null)}
          onCreate={(data) => {
            if (makeCards([data], { poolId: modal.pool?.id })) {
              setModal(null);
            }
          }}
        />
      )}
      {["pool", "member", "org"].includes(modal?.type) && (
        <SimpleForm
          type={modal.type}
          state={state}
          onClose={() => setModal(null)}
          onSave={(data) => {
            if (modal.type === "pool")
              update(
                (s) => ({
                  ...s,
                  pools: [
                    ...s.pools,
                    { id: id("pool"), name: data.name, amount: Number(data.amount), available: 0 },
                  ],
                }),
                "Sample pool created",
              );
            if (modal.type === "member")
              update(
                (s) => ({ ...s, team: [...s.team, { id: id("member"), ...data }] }),
                "Sample member added; no invitation sent",
              );
            if (modal.type === "org")
              update((s) => ({ ...s, org: data.name }), "Workspace name updated");
            setModal(null);
          }}
        />
      )}
      {modal?.type === "reset" && (
        <Dialog title="Reset sample workspace?" onClose={() => setModal(null)}>
          <p className="notice">
            Replace this browser’s sample payouts, settings, and members with the original demo
            data. No live records are affected.
          </p>
          <div className="form-actions">
            <Button subtle onClick={() => setModal(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                setState(initialWorkspace());
                setModal(null);
                setNotice("Sample workspace reset.");
              }}
            >
              Reset sample data
            </Button>
          </div>
        </Dialog>
      )}
      {card && (
        <Dialog title="Payout details" onClose={() => setSelected(null)}>
          <PaymentCard
            name={card.name.toUpperCase()}
            amount={card.amount}
            variant={card.variant}
            last4={card.last4}
          />
          <div className="detail-list">
            {[
              ["Order ID", card.id],
              ["Recipient", card.email],
              ["Cardholder", card.name],
              ["Cost center", card.costCenter],
              ["Memo", card.memo || "None"],
              ["Status", card.status],
              ["Settlement route", "USDG on Robinhood Chain · sample"],
              ["Created", new Date(card.created).toLocaleString()],
            ].map(([label, value]) => (
              <div key={label}>
                <span>{label}</span>
                <strong>{value}</strong>
              </div>
            ))}
          </div>
          <p className="notice">
            The recipient opens the card through a private emailed link. This sandbox stores only an
            ID, status, and sample last four digits.
          </p>
          <div className="form-actions">
            {["Awaiting funds", "Pending approval"].includes(card.status) && (
              <Button
                subtle
                disabled={!canBuy}
                onClick={() =>
                  changeStatus(card.id, "Cancelled", "Unfunded sample order cancelled")
                }
              >
                Cancel request
              </Button>
            )}
            {card.status === "Awaiting funds" && (
              <Button
                disabled={!canBuy}
                onClick={() =>
                  changeStatus(
                    card.id,
                    "Delivered",
                    "Sample funding confirmed; provider delivery simulated",
                  )
                }
              >
                Simulate funding & delivery
              </Button>
            )}
            {card.status === "Failed" && (
              <>
                <Button
                  subtle
                  disabled={!canBuy}
                  onClick={() =>
                    changeStatus(card.id, "Refunded", "Unfulfilled sample order refunded")
                  }
                >
                  Simulate refund
                </Button>
                <Button
                  disabled={!canBuy}
                  onClick={() => changeStatus(card.id, "Delivered", "Failed sample order retried")}
                >
                  Retry delivery
                </Button>
              </>
            )}
            {card.status === "Delivered" && (
              <Button
                subtle
                onClick={() =>
                  update((s) => s, "Provider-email resend request simulated; no email sent")
                }
              >
                <Mail size={14} /> Simulate resend
              </Button>
            )}
            <Button
              subtle
              onClick={() =>
                download(card.id + ".json", JSON.stringify(card, null, 2), "application/json")
              }
            >
              <Download size={14} /> Receipt
            </Button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

function CreatePayout({ policy, cards, pool, onClose, onCreate }) {
  const [product, setProduct] = useState(pool ? catalog[0] : null);
  const [expanded, setExpanded] = useState(null);
  const [data, setData] = useState({
    name: "",
    email: "",
    amount: pool?.amount || 250,
    costCenter: pool?.name || "Studio",
    memo: "",
  });
  const [error, setError] = useState("");
  const [step, setStep] = useState(pool ? 1 : 0);
  const [busy, setBusy] = useState(false);
  const [expires, setExpires] = useState(0);
  const [seconds, setSeconds] = useState(900);
  useEffect(() => {
    if (step !== 2) return;
    const timer = setInterval(
      () => setSeconds(Math.max(0, Math.ceil((expires - Date.now()) / 1000))),
      1000,
    );
    return () => clearInterval(timer);
  }, [step, expires]);
  const edit = (key, value) => setData((s) => ({ ...s, [key]: value }));
  const fee = Math.round(Number(data.amount) * 0.03 * 100) / 100;
  const stepTitle =
    step === 0
      ? "Choose a card"
      : step === 1
        ? pool
          ? "Assign a pool card"
          : "Create a prepaid payout"
        : "Review your sample quote";
  return (
    <Dialog title={stepTitle} onClose={onClose}>
      {step === 0 ? (
        <div className="k-form catalog-picker">
          <p className="notice">Issued instantly · charged to your account balance.</p>
          <div className="catalog-list">
            {catalog.map((p) => {
              const selected = product?.id === p.id;
              return (
                <div
                  key={p.id}
                  className={`catalog-card ${selected ? "selected" : ""}`}
                  onClick={() => setProduct(p)}
                  role="button"
                  tabIndex={0}
                  aria-pressed={selected}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setProduct(p);
                    }
                  }}
                >
                  <div className="catalog-network-icon">
                    {p.network === "Visa" ? (
                      <span className="visa-badge">VISA</span>
                    ) : (
                      <svg
                        viewBox="0 0 36 24"
                        width="36"
                        height="24"
                        fill="none"
                        xmlns="http://www.w3.org/2000/svg"
                      >
                        <circle cx="13" cy="12" r="10" fill="#EB001B" />
                        <circle cx="23" cy="12" r="10" fill="#F79E1B" />
                        <path d="M18 4.6a10 10 0 0 1 0 14.8 10 10 0 0 1 0-14.8z" fill="#FF5F00" />
                      </svg>
                    )}
                  </div>
                  <div className="catalog-card-body">
                    <div className="catalog-card-title">
                      <strong>{p.label}</strong>
                      <span className="catalog-bin">BIN {p.bin}</span>
                      {p.tag && <span className="catalog-tag">{p.tag}</span>}
                    </div>
                    <p className="catalog-desc">{p.description}</p>
                  </div>
                  <div className="catalog-card-price">${p.min}</div>
                  <div className={`catalog-radio ${selected ? "checked" : ""}`} />
                </div>
              );
            })}
          </div>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions">
            <Button subtle type="button" onClick={onClose}>
              Cancel
            </Button>
            <Button
              disabled={!product}
              onClick={() => {
                if (!product) {
                  setError("Select a card type to continue.");
                  return;
                }
                setError("");
                setData((d) => ({
                  ...d,
                  amount: Math.max(product.min, Math.min(d.amount, product.max)),
                }));
                setStep(1);
              }}
            >
              Continue <ArrowRight size={15} />
            </Button>
          </div>
        </div>
      ) : step === 1 ? (
        <form
          className="k-form"
          onSubmit={(e) => {
            e.preventDefault();
            const err = validatePayout(data, policy, cards);
            setError(err);
            if (!err) {
              setExpires(Date.now() + 15 * 60 * 1000);
              setSeconds(900);
              setStep(2);
            }
          }}
        >
          {product && (
            <div
              className="selected-product-banner"
              onClick={() => {
                if (!pool) setStep(0);
              }}
              role={pool ? undefined : "button"}
              tabIndex={pool ? undefined : 0}
            >
              <div className={`catalog-network-badge small ${product.network.toLowerCase()}`}>
                {product.network}
              </div>
              <span>{product.label}</span>
              <span className="catalog-bin">{product.bin}</span>
              {!pool && <span className="change-link">Change</span>}
            </div>
          )}
          <p className="notice">
            Use fictional recipient details. This sandbox saves them in your browser.
          </p>
          <div className="field-grid">
            <Field label="Cardholder name">
              <input
                required
                value={data.name}
                onChange={(e) => edit("name", e.target.value)}
                placeholder="Alex Lee"
                maxLength={80}
              />
            </Field>
            <Field label="Recipient email">
              <input
                type="email"
                required
                value={data.email}
                onChange={(e) => edit("email", e.target.value)}
                placeholder="alex@example.com"
              />
            </Field>
          </div>
          <div className="field-grid">
            <Field label={`Card value (USD) · $${product?.min || 25}–$${product?.max || 1000}`}>
              <input
                type="number"
                required
                min={product?.min || 25}
                max={product?.max || 1000}
                step="0.01"
                value={data.amount}
                disabled={!!pool}
                onChange={(e) => edit("amount", e.target.value)}
              />
            </Field>
            <Field label="Cost center">
              <input
                required
                value={data.costCenter}
                onChange={(e) => edit("costCenter", e.target.value)}
                maxLength={60}
              />
            </Field>
          </div>
          <Field label="Memo">
            <input
              value={data.memo}
              onChange={(e) => edit("memo", e.target.value)}
              placeholder="September project"
              maxLength={200}
            />
          </Field>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions">
            <Button subtle type="button" onClick={() => (pool ? onClose() : setStep(0))}>
              {pool ? "Cancel" : "Back"}
            </Button>
            <Button type="submit">
              Review payout <ArrowRight size={15} />
            </Button>
          </div>
        </form>
      ) : (
        <div className="k-form">
          <PaymentCard
            name={data.name.toUpperCase()}
            amount={data.amount}
            variant={product?.network === "Mastercard" ? 1 : 0}
          />
          {product && (
            <div className="quote-product-tag">
              <span className={`catalog-network-badge small ${product.network.toLowerCase()}`}>
                {product.network}
              </span>
              {product.label} · BIN {product.bin}
            </div>
          )}
          <div className="quote-timer">
            <Clock size={14} />
            {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")} remaining · sample
            quote
          </div>
          <div className="detail-list">
            {[
              ["Recipient", data.email],
              ["Face value", money(data.amount)],
              ["Provider fee", "Excluded from sample"],
              ["Relay fee", "Excluded from sample"],
              ["Kestrel fee (sample 3%)", money(fee)],
              ["Sample subtotal", money(Number(data.amount) + fee)],
              ["Maximum payable", "Requires a live quote"],
              ["Card product", product?.label || "Virtual prepaid · US"],
              ["Funding asset / network", "USDG / Robinhood Chain · sample"],
              [
                "Approval",
                Number(data.amount) >= policy.threshold
                  ? "Required before funding"
                  : "Within policy",
              ],
            ].map(([t, v]) => (
              <div key={t}>
                <span>{t}</span>
                <strong>{v}</strong>
              </div>
            ))}
          </div>
          <p className="notice">
            US sample program. No reloads, cash withdrawals or ATM use. Live quotes must show
            provider limits, fees, expiry and the maximum payable before signing. This simulation
            moves no funds. <a href="/docs#fees">Review fee details</a>
          </p>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions">
            <Button subtle onClick={() => setStep(1)} disabled={busy}>
              Back
            </Button>
            <Button
              disabled={busy || !seconds}
              onClick={() => {
                setBusy(true);
                setTimeout(() => {
                  const err = validatePayout(data, policy, cards);
                  if (err) {
                    setError(err);
                    setBusy(false);
                    return;
                  }
                  onCreate(data);
                  setBusy(false);
                }, 450);
              }}
            >
              {busy
                ? "Preparing sample…"
                : !seconds
                  ? "Quote expired"
                  : Number(data.amount) >= policy.threshold
                    ? "Request approval"
                    : "Simulate funding & delivery"}
            </Button>
          </div>
          {!seconds && (
            <Button
              subtle
              onClick={() => {
                setExpires(Date.now() + 900000);
                setSeconds(900);
              }}
            >
              Refresh sample quote
            </Button>
          )}
        </div>
      )}
    </Dialog>
  );
}
function SimpleForm({ type, state, onClose, onSave }) {
  const [error, setError] = useState("");
  return (
    <Dialog
      title={
        type === "pool"
          ? "Create an inventory pool"
          : type === "member"
            ? "Add a sample team member"
            : "Workspace name"
      }
      onClose={onClose}
    >
      <form
        className="k-form"
        onSubmit={(e) => {
          e.preventDefault();
          const data = Object.fromEntries(new FormData(e.currentTarget));
          if (
            type === "member" &&
            state.team.some((x) => x.email.toLowerCase() === data.email.toLowerCase())
          ) {
            setError("This email is already a member.");
            return;
          }
          onSave(data);
        }}
      >
        <Field label={type === "org" ? "Workspace name" : "Name"}>
          <input
            name="name"
            defaultValue={type === "org" ? state.org : ""}
            required
            maxLength={60}
          />
        </Field>
        {type === "pool" && (
          <Field label="Card value (USD)">
            <input
              name="amount"
              type="number"
              min="25"
              max="1000"
              step="0.01"
              required
              defaultValue="250"
            />
          </Field>
        )}
        {type === "member" && (
          <>
            <Field label="Email">
              <input name="email" type="email" required />
            </Field>
            <Field label="Role">
              <select name="role">
                {["Buyer", "Approver", "Viewer", "Owner"].map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
            </Field>
            <p className="notice">
              Adds a local sample member. No invitation or account is created.
            </p>
          </>
        )}
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        <div className="form-actions">
          <Button subtle type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit">
            Save {type === "member" ? "sample member" : type === "pool" ? "pool" : "name"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
function Bulk({ state, canBuy, makeCards, onOpen, changeStatus, update, setNotice }) {
  const [text, setText] = useState("");
  const [name, setName] = useState("September team rewards");
  const [result, setResult] = useState(null);
  const [partial, setPartial] = useState(false);
  const [busy, setBusy] = useState(false);
  const total = (result?.rows || []).reduce((sum, x) => sum + x.amount, 0);
  const errors = result?.rows.filter((r) => r.error) || [];
  return (
    <>
      <section className="k-glass dashboard-panel bulk-panel">
        <div className="panel-heading">
          <div>
            <h2>Prepare your recipients</h2>
            <p>
              Required columns: email, name, amount. Optional columns include costCenter (or
              cost_center), design and memo.
            </p>
          </div>
          <Button subtle onClick={() => download("kestrel-recipients.csv", sampleCSV, "text/csv")}>
            <Download size={14} /> Sample CSV
          </Button>
        </div>
        <div className="bulk-layout">
          <div className="k-form">
            <Field label="Batch name">
              <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
            </Field>
            <Field label="Upload CSV">
              <input
                type="file"
                accept=".csv,text/csv"
                onChange={async (e) => {
                  const file = e.target.files[0];
                  if (!file) return;
                  if (file.size > 1048576) {
                    setNotice("Keep the CSV below 1 MB.");
                    return;
                  }
                  setText(await file.text());
                  setResult(null);
                }}
              />
            </Field>
            <Field label="Recipient CSV">
              <textarea
                rows={7}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setResult(null);
                }}
                placeholder={sampleCSV}
              />
            </Field>
            <div className="form-actions">
              <Button
                subtle
                onClick={() => {
                  setText(sampleCSV);
                  setResult(null);
                }}
              >
                Load sample rows
              </Button>
              <Button onClick={() => setResult(parseCSV(text, state.policy))}>
                Validate recipients
              </Button>
            </div>
          </div>
          <div className="bulk-guidance">
            <FileSpreadsheet size={36} strokeWidth={1} />
            <h3>A clean batch starts here.</h3>
            <p>
              Check recipient names and emails before funding. Duplicate emails, missing fields, and
              values outside policy are caught in review.
            </p>
            <ul>
              <li>Up to 500 sandbox recipients</li>
              <li>{money(state.policy.cap)} per-card policy cap</li>
              <li>Approvals from {money(state.policy.threshold)} per batch</li>
              <li>Each recipient gets an order record</li>
            </ul>
            <a href="/blog/bulk-payouts" className="text-link">
              Read the batch guide <ArrowUpRight size={14} />
            </a>
          </div>
        </div>
      </section>
      {result && (
        <section className="k-glass dashboard-panel">
          <div className="panel-heading">
            <h2>Batch review</h2>
            <Badge>{result.rows.length} recipients</Badge>
          </div>
          {result.error && (
            <p className="form-error" role="alert">
              {result.error}
            </p>
          )}
          {result.rows.length > 0 && (
            <>
              <div className="table-scroll">
                <table className="k-table">
                  <thead>
                    <tr>
                      <th>Row</th>
                      <th>Recipient</th>
                      <th>Amount</th>
                      <th>Validation</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.rows.map((r) => (
                      <tr key={r.row}>
                        <td className="mono">{r.row}</td>
                        <td>
                          {r.name}
                          <small>{r.email}</small>
                        </td>
                        <td className="mono">{money(r.amount)}</td>
                        <td className={r.error ? "orange" : ""}>{r.error || "Ready"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="batch-summary">
                <strong>
                  {money(total)} <span>total face value</span>
                </strong>
                <p>
                  {errors.length
                    ? "Correct the invalid rows before funding."
                    : total >= state.policy.threshold
                      ? "This batch requires approval."
                      : "Within policy. Funding and delivery are simulated."}
                </p>
                {
                  <label className="check-label">
                    <input
                      type="checkbox"
                      checked={partial}
                      onChange={(e) => setPartial(e.target.checked)}
                    />{" "}
                    Simulate one failed delivery to test recovery
                  </label>
                }
                <Button
                  disabled={!canBuy || busy || !!errors.length || !!result.error || !name.trim()}
                  onClick={() => {
                    setBusy(true);
                    setTimeout(() => {
                      if (makeCards(result.rows, { batchName: name, partial })) {
                        setResult(null);
                        setText("");
                      }
                      setBusy(false);
                    }, 500);
                  }}
                >
                  {busy
                    ? "Preparing sample batch…"
                    : total >= state.policy.threshold
                      ? "Request batch approval"
                      : "Simulate batch funding"}
                </Button>
              </div>
            </>
          )}
        </section>
      )}
      <section className="k-glass dashboard-panel">
        <div className="panel-heading">
          <h2>Batch history</h2>
          <Badge>{state.batches.length} batches</Badge>
        </div>
        {state.batches.length ? (
          state.batches.map((b) => {
            const cards = state.cards.filter((c) => c.batchId === b.id);
            const failed = cards.filter((c) => c.status === "Failed");
            return (
              <div className="batch-history" key={b.id}>
                <div className="panel-heading">
                  <div>
                    <h3>{b.name}</h3>
                    <p>
                      {b.id} · {cards.filter((c) => c.status === "Delivered").length}/{b.count}{" "}
                      delivered · sample
                    </p>
                  </div>
                  <Button subtle onClick={() => download(b.id + ".csv", toCSV(cards), "text/csv")}>
                    <Download size={13} /> Report
                  </Button>
                </div>
                <Orders cards={cards} onOpen={onOpen} />
                {cards.some((c) => c.status === "Awaiting funds") &&
                  !cards.some((c) => c.status === "Pending approval") && (
                    <div className="form-actions">
                      <Button
                        disabled={!canBuy}
                        onClick={() =>
                          update(
                            (s) => ({
                              ...s,
                              cards: s.cards.map((c) =>
                                c.batchId === b.id && c.status === "Awaiting funds"
                                  ? {
                                      ...c,
                                      status:
                                        b.partial && c.id === cards.at(-1)?.id
                                          ? "Failed"
                                          : "Delivered",
                                      last4: String(Math.floor(1000 + Math.random() * 9000)),
                                    }
                                  : c,
                              ),
                            }),
                            "Approved sample batch funded; provider fulfilment simulated",
                          )
                        }
                      >
                        Simulate approved batch funding
                      </Button>
                    </div>
                  )}
                {failed.map((c) => (
                  <div className="failure-recovery" key={c.id}>
                    <span>{c.name}: delivery failed.</span>
                    <Button
                      subtle
                      disabled={!canBuy}
                      onClick={() => changeStatus(c.id, "Refunded", "Failed batch item refunded")}
                    >
                      Simulate refund
                    </Button>
                    <Button
                      disabled={!canBuy}
                      onClick={() => changeStatus(c.id, "Delivered", "Failed batch item retried")}
                    >
                      Retry item
                    </Button>
                  </div>
                ))}
              </div>
            );
          })
        ) : (
          <Empty title="Your first batch starts with a file.">
            Validate your recipients above and review the total before creating a sample batch.
          </Empty>
        )}
      </section>
    </>
  );
}
function Developers({ state, update, canManage }) {
  const [secret, setSecret] = useState(null);
  const [creating, setCreating] = useState(false);
  const [url, setUrl] = useState(state.webhook);
  const [error, setError] = useState("");
  const payload = {
    id: "evt_sample",
    type: "card.delivered",
    createdAt: new Date().toISOString(),
    data: { orderId: "ord_studio01", status: "Delivered", cardId: "card_sample", last4: "2048" },
  };
  return (
    <>
      <section className="k-glass dashboard-panel">
        <div className="panel-heading">
          <div>
            <h2>Sandbox key records</h2>
            <p>Local demonstration keys. They cannot authenticate to a live service.</p>
          </div>
          <Button disabled={!canManage} onClick={() => setCreating(true)}>
            <Plus size={14} /> Create sample key
          </Button>
        </div>
        {state.keys.length ? (
          state.keys.map((k) => (
            <div className="api-key-row" key={k.id}>
              <Code2 size={18} />
              <div>
                <h3>{k.name}</h3>
                <code>{k.prefix}••••••••</code>
              </div>
              <Badge>{k.revoked ? "Revoked" : "Sample"}</Badge>
              <Button
                subtle
                disabled={!canManage || k.revoked}
                onClick={() =>
                  update(
                    (s) => ({
                      ...s,
                      keys: s.keys.map((x) => (x.id === k.id ? { ...x, revoked: true } : x)),
                    }),
                    "Sample key revoked",
                  )
                }
              >
                Revoke
              </Button>
            </div>
          ))
        ) : (
          <Empty title="Build with a clear boundary.">
            Create a demo key to explore the reveal-once and revoke flow.
          </Empty>
        )}
      </section>
      <section className="k-glass dashboard-panel">
        <div className="panel-heading">
          <div>
            <h2>Webhook endpoint</h2>
            <p>Configure a local sample record. No requests are sent.</p>
          </div>
          <Badge>Sample configuration</Badge>
        </div>
        <form
          className="webhook-form"
          onSubmit={(e) => {
            e.preventDefault();
            try {
              const parsed = new URL(url);
              if (parsed.protocol !== "https:") throw Error();
              setError("");
              update((s) => ({ ...s, webhook: url }), "Sample webhook endpoint saved");
            } catch {
              setError("Enter a valid HTTPS endpoint.");
            }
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
          <Button type="submit" disabled={!canManage}>
            Save endpoint
          </Button>
        </form>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <hr className="separator" />
        <div className="panel-heading">
          <h3>Card delivered · sample event</h3>
          <Button
            subtle
            onClick={() =>
              download(
                "card-delivered.sample.json",
                JSON.stringify(payload, null, 2),
                "application/json",
              )
            }
          >
            <Download size={14} /> Payload
          </Button>
        </div>
        <pre className="code-block">{JSON.stringify(payload, null, 2)}</pre>
        <p className="notice">
          Live webhook signing, event IDs, retries, and replay protection are required in the
          production backend. Full card credentials must never be included.
        </p>
      </section>
      <div className="policy-summary k-glass">
        <Code2 size={22} />
        <div>
          <h3>Ready to build the live integration?</h3>
          <p>Read the API contracts and provider responsibilities.</p>
        </div>
        <Button href="/docs#api" subtle>
          Open documentation <ArrowUpRight size={15} />
        </Button>
      </div>
      {creating && (
        <Dialog title="Create a sample API key" onClose={() => setCreating(false)}>
          <form
            className="k-form"
            onSubmit={(e) => {
              e.preventDefault();
              const name = new FormData(e.currentTarget).get("name");
              const value = "sk_demo_" + crypto.randomUUID().replaceAll("-", "");
              update(
                (s) => ({
                  ...s,
                  keys: [
                    ...s.keys,
                    {
                      id: id("key"),
                      name,
                      prefix: value.slice(0, 16),
                      created: new Date().toISOString(),
                      revoked: false,
                    },
                  ],
                }),
                "Demo key record created",
              );
              setSecret(value);
              setCreating(false);
            }}
          >
            <Field label="Key name">
              <input name="name" required maxLength={60} placeholder="Development workspace" />
            </Field>
            <p className="notice">
              The demo token is revealed once. Only its prefix is stored locally; it grants no
              service access.
            </p>
            <div className="form-actions">
              <Button type="submit">Create sample key</Button>
            </div>
          </form>
        </Dialog>
      )}
      {secret && (
        <Dialog title="Copy your demo token" onClose={() => setSecret(null)}>
          <p className="notice">
            This is the only reveal. The demo token is inactive and cannot authorize a payment or
            request.
          </p>
          <pre className="code-block secret">{secret}</pre>
          <div className="form-actions">
            <CopyButton value={secret} />
            <Button onClick={() => setSecret(null)}>I’ve copied it</Button>
          </div>
        </Dialog>
      )}
    </>
  );
}
function Settings({ state, update, canManage, onReset }) {
  const [error, setError] = useState("");
  return (
    <>
      <section className="k-glass dashboard-panel">
        <div className="panel-heading">
          <div>
            <h2>Spend policy</h2>
            <p>Applied to new sample payouts and batch validation.</p>
          </div>
          <Badge>Organization controls</Badge>
        </div>
        <form
          className="k-form"
          onSubmit={(e) => {
            e.preventDefault();
            const fd = new FormData(e.currentTarget);
            const p = {
              cap: Number(fd.get("cap")),
              budget: Number(fd.get("budget")),
              threshold: Number(fd.get("threshold")),
            };
            if (
              p.cap < 25 ||
              p.cap > 1000 ||
              p.budget < reservedTotal(state.cards) ||
              p.threshold < 25 ||
              p.threshold > p.budget
            ) {
              setError(
                "Cap must be $25–$1,000. Budget must cover existing reserved orders. Threshold must be between $25 and the budget.",
              );
              return;
            }
            setError("");
            update((s) => ({ ...s, policy: p }), "Workspace spend policy saved");
          }}
        >
          <div className="field-grid">
            <Field label="Per-card cap (USD)">
              <input
                name="cap"
                type="number"
                min="25"
                max="1000"
                required
                defaultValue={state.policy.cap}
              />
            </Field>
            <Field label="Workspace budget (USD)">
              <input
                name="budget"
                type="number"
                min="25"
                required
                defaultValue={state.policy.budget}
              />
            </Field>
          </div>
          <Field label="Approval threshold (USD)">
            <input
              name="threshold"
              type="number"
              min="25"
              required
              defaultValue={state.policy.threshold}
            />
          </Field>
          <p className="notice">
            Reserved face value: {money(reservedTotal(state.cards))}. Sample budgets include
            delivered and pending orders; rejected and refunded orders release the reservation.
          </p>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions">
            <Button type="submit" disabled={!canManage}>
              Save policy
            </Button>
          </div>
        </form>
      </section>
      <section className="k-glass dashboard-panel">
        <div className="panel-heading">
          <div>
            <h2>Preview data</h2>
            <p>All workspace changes are stored in this browser.</p>
          </div>
          <Button subtle disabled={!canManage} onClick={onReset}>
            <RefreshCw size={14} /> Reset sample data
          </Button>
        </div>
        <p className="notice">
          Production requires authenticated organization membership, a database, and server-enforced
          permissions. The role switch previews UI permissions only.
        </p>
      </section>
    </>
  );
}
function Support({ state, onOpen }) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState(undefined);
  return (
    <>
      <section className="k-glass dashboard-panel">
        <div className="panel-heading">
          <div>
            <h2>Find a payout</h2>
            <p>Search a local sample order by ID or recipient email.</p>
          </div>
          <LifeBuoy size={24} />
        </div>
        <form
          className="lookup-form"
          onSubmit={(e) => {
            e.preventDefault();
            setFound(
              state.cards.find(
                (c) =>
                  c.id.toLowerCase() === q.trim().toLowerCase() ||
                  c.email.toLowerCase() === q.trim().toLowerCase(),
              ) || null,
            );
          }}
        >
          <Field label="Order ID or recipient email">
            <input
              required
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="ord_studio01"
            />
          </Field>
          <Button type="submit">
            Find payout <Search size={14} />
          </Button>
        </form>
        {found === null && (
          <Empty title="No matching order found.">Check the ID or email and try again.</Empty>
        )}
        {found && (
          <div className="lookup-result">
            <Status status={found.status} />
            <h3>
              {found.name} · {money(found.amount)}
            </h3>
            <p>{found.id}</p>
            <Button subtle onClick={() => onOpen(found.id)}>
              View order details <ArrowUpRight size={14} />
            </Button>
          </div>
        )}
      </section>
      <div className="quick-grid">
        {[
          [
            "Delivered cards",
            "Recipients open their card through a private emailed link. Card usage questions follow the issuer’s program.",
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
      <p className="notice">
        No support message is sent from this preview. Live contact and response terms will be
        published before launch.
      </p>
    </>
  );
}
