import { Link, useNavigate } from "@tanstack/react-router";
import React, { useEffect, useLayoutEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  FileSpreadsheet,
  ShieldCheck,
  Code2,
  CreditCard,
  Search,
  ChevronDown,
  Clock3,
  CheckCheck,
  Settings2,
  Menu,
  Plus,
  BookOpen,
  Globe,
  PanelLeftClose,
  PanelLeftOpen,
  X,
  Layers,
  CircleAlert,
} from "lucide-react";
import { Brand, Button, Dialog, PaymentCard } from "./components.jsx";
import { money, reservedTotal } from "./workspace.js";

const shortDate = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const isPlainClick = (e) => e.button === 0 && !e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey;
const pathTo = (key) => (key === "overview" ? "/dashboard" : "/dashboard/" + key);
const initials = (name) =>
  name
    .trim()
    .split(/\s+/)
    .map((w) => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
const amountOf = (cards) => cards.reduce((sum, x) => sum + Number(x.amount), 0);

function SearchWorkspace({ routes, cards, onOpen, onClose }) {
  const navigate = useNavigate();
  const [term, setTerm] = useState("");
  const needle = term.trim().toLowerCase();
  const pages = routes.filter(([, label]) => label.toLowerCase().includes(needle));
  const orders = cards
    .filter((c) =>
      [c.name, c.email, c.id, c.costCenter].some((v) => v?.toLowerCase().includes(needle)),
    )
    .slice(0, 6);
  const input = useRef(null);
  useEffect(() => {
    input.current?.focus();
  }, []);
  return (
    <Dialog title="Search workspace" className="ws-find" onClose={onClose}>
      <label className="search-field">
        <Search size={17} />
        <input
          type="search"
          ref={input}
          aria-label="Search workspace"
          placeholder="Pages, recipients, orders or cost centers"
          value={term}
          onChange={(e) => setTerm(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (pages.length) {
                onClose();
                navigate({ to: pathTo(pages[0][0]) });
              } else if (orders.length) onOpen(orders[0].id);
            }
          }}
        />
      </label>
      {pages.length > 0 && <p className="ws-category">Pages</p>}
      {pages.map(([key, label, Icon]) => (
        <Link
          className="ws-result"
          to={pathTo(key)}
          key={key}
          onClick={(e) => {
            if (isPlainClick(e)) onClose();
          }}
        >
          <Icon size={16} />
          {label}
          <ArrowUpRight size={14} />
        </Link>
      ))}
      {orders.length > 0 && <p className="ws-category">Payouts</p>}
      {orders.map((c) => (
        <button type="button" className="ws-result" key={c.id} onClick={() => onOpen(c.id)}>
          <span className="avatar">{initials(c.name)}</span>
          <span>
            {c.name}
            <small>{c.email}</small>
          </span>
          <strong>{money(c.amount)}</strong>
        </button>
      ))}
      {!orders.length && !pages.length && (
        <p className="ws-category" role="status">
          No pages or payouts found.
        </p>
      )}
    </Dialog>
  );
}

export function Navigation({
  state,
  role,
  setRole,
  menu,
  setMenu,
  route,
  routes,
  pending,
  setModal,
  setNotice,
  open,
  blocked,
  compact,
  toggleCompact,
  live,
}) {
  const nav = useRef(null);
  useLayoutEffect(() => {
    const list = nav.current;
    const position = () => {
      const current = list.querySelector("[data-current]");
      if (!current) return;
      list.style.setProperty("--row-left", current.offsetLeft + "px");
      list.style.setProperty("--row-width", current.offsetWidth + "px");
      list.style.setProperty("--row-top", current.offsetTop + "px");
      list.style.setProperty("--row-height", current.offsetHeight + "px");
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(list);
    return () => observer.disconnect();
  }, [route, compact, menu]);
  useEffect(() => {
    const desktop = matchMedia("(min-width:1081px)");
    const close = () => {
      if (desktop.matches) setMenu(false);
    };
    desktop.addEventListener("change", close);
    return () => desktop.removeEventListener("change", close);
  }, [setMenu]);
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    function keys(e) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k" && !blocked && !menu) {
        e.preventDefault();
        if (!e.repeat) setSearching((v) => !v);
      }
    }
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  }, [blocked, menu]);
  useEffect(() => setSearching(false), [route]);
  const orgInitials = initials(state.org);
  const Collapse = compact ? PanelLeftOpen : PanelLeftClose;
  return (
    <>
      <aside
        className={"workspace-sidebar" + (menu ? " open" : "")}
        aria-label="Sidebar"
        id="workspace-sidebar"
      >
        <div className="ws-logo">
          <Brand />
          <button
            type="button"
            className="workspace-fold"
            aria-label={compact ? "Expand sidebar" : "Collapse sidebar"}
            title={compact ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!compact}
            aria-controls="workspace-sidebar"
            onClick={toggleCompact}
          >
            <Collapse size={17} strokeWidth={1.6} />
          </button>
          <button
            type="button"
            className="workspace-menu icon-button"
            aria-label="Close menu"
            onClick={() => setMenu(false)}
          >
            <X size={18} />
          </button>
        </div>
        <button
          className="workspace-org"
          aria-label={state.org + " organization"}
          title={state.org}
          disabled={live ? !live.onSwitchOrg : role !== "Owner"}
          onClick={() => {
            setMenu(false);
            if (live) live.onSwitchOrg?.();
            else setModal({ type: "org" });
          }}
        >
          <span className="avatar">{orgInitials}</span>
          <span>
            {state.org}
            <small>Organization</small>
          </span>
          <Settings2 size={15} />
        </button>
        <nav aria-label="Workspace" ref={nav}>
          <span aria-hidden="true" className="ws-track" />
          {routes.map(([key, label, Icon], i) => (
            <React.Fragment key={key}>
              {[0, 6].includes(i) && (
                <div className="ws-category">{i === 0 ? "Payments" : "Manage"}</div>
              )}
              <Link
                to={pathTo(key)}
                activeOptions={{ exact: true, includeSearch: false }}
                title={label}
                aria-label={
                  key === "approvals" && pending.length
                    ? label + ", " + pending.length + " pending"
                    : label
                }
                data-current={key === route ? "" : undefined}
                className={key === route ? "current-page" : ""}
                onClick={(e) => {
                  if (isPlainClick(e)) setMenu(false);
                }}
              >
                <Icon size={18} strokeWidth={1.65} />
                <span>{label}</span>
                {key === "approvals" && pending.length > 0 && <small>{pending.length}</small>}
              </Link>
            </React.Fragment>
          ))}
        </nav>
        <div className="sidebar-bottom">
          {live ? (
            <a
              className="ws-guide-link"
              href="/docs"
              title="Documentation"
              aria-label="Documentation"
            >
              <BookOpen size={16} />
              <span>Documentation</span> <ArrowUpRight size={14} />
            </a>
          ) : (
            <a
              className="ws-guide-link"
              href="/docs#sandbox"
              title="Sandbox guide"
              aria-label="Sandbox guide"
            >
              <BookOpen size={16} />
              <span>Sandbox guide</span> <ArrowUpRight size={14} />
            </a>
          )}
          <a href="/" title="Back to website" aria-label="Back to website">
            <Globe size={16} />
            <span>Back to website</span> <ArrowUpRight size={14} />
          </a>
        </div>
      </aside>
      {menu && (
        <button
          className="sidebar-dismiss"
          aria-label="Close workspace navigation"
          onClick={() => setMenu(false)}
        />
      )}
      <header className="workspace-topbar">
        <a className="ws-small-logo" href="/" aria-label="Kestrel home">
          <span className="brand-mark" />
        </a>
        <button
          className="workspace-menu icon-button"
          aria-label="Open workspace navigation"
          aria-expanded={menu}
          aria-controls="workspace-sidebar"
          onClick={() => setMenu(true)}
        >
          <Menu size={20} />
        </button>
        <button
          type="button"
          className="ws-search"
          aria-label="Search workspace"
          aria-keyshortcuts="Control+k Meta+k"
          onClick={() => setSearching(true)}
        >
          <Search size={16} />
          <span>Search workspace</span>
          <kbd>{/Mac/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}</kbd>
        </button>
        {live ? (
          <div className="workspace-profile">
            <span className="role-switch" title="Your role in this organization">
              {live.roleLabel}
            </span>
            <button type="button" className="k-button subtle" onClick={live.onSignOut}>
              Sign out
            </button>
            <span className="avatar">{orgInitials}</span>
          </div>
        ) : (
          <div className="workspace-profile">
            <a href="/docs#sandbox" className="ws-sandbox">
              <span />
              Sandbox
            </a>
            <label className="role-switch">
              View as
              <select
                aria-label="Preview role"
                value={role}
                onChange={(e) => {
                  setRole(e.target.value);
                  setNotice("Role preview changed. This does not grant real access.");
                }}
              >
                {["Owner", "Approver", "Buyer", "Viewer"].map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
              <ChevronDown size={13} />
            </label>
            <span className="avatar">{orgInitials}</span>
          </div>
        )}
      </header>
      {searching && (
        <SearchWorkspace
          cards={state.cards}
          routes={routes}
          onOpen={(id) => {
            setSearching(false);
            open(id);
          }}
          onClose={() => setSearching(false)}
        />
      )}
    </>
  );
}

export function PageTitle({ title, route, canBuy, setModal, description, live }) {
  const overview = route === "overview";
  return (
    <div className="workspace-page-title">
      <div>
        <h1>{overview ? "Payout overview" : title}</h1>
        {overview && !live ? (
          <p>Sample data in this browser only. Payments, card issuance and emails are simulated.</p>
        ) : (
          <p>{description}</p>
        )}
      </div>
      {(overview || route === "cards") && (
        <div className="ws-actions">
          {overview && (
            <Link className="k-button subtle" to="/dashboard/bulk">
              <FileSpreadsheet size={16} />
              Bulk payouts
            </Link>
          )}
          <Button
            disabled={!canBuy}
            onClick={() => (live ? live.onNewPayout() : setModal({ type: "create" }))}
          >
            <Plus size={17} />
            New payout
          </Button>
        </div>
      )}
    </div>
  );
}

export function Currency({ value }) {
  const [main, cents] = money(value).split(".");
  return (
    <>
      {main}
      <span className="ws-cents">.{cents}</span>
    </>
  );
}

// Points are individual orders, not equal intervals of time. Group adjacent orders
// for larger ledgers to cap the amount of data drawn and keep touch targets usable.
function makeSeries(cards, cumulative) {
  const sorted = [...cards].sort((a, b) => a.created.localeCompare(b.created));
  const size = Math.max(1, Math.ceil(sorted.length / 24));
  let running = 0;
  const data = [];
  for (let i = 0; i < sorted.length; i += size) {
    const part = sorted.slice(i, i + size);
    const amount = amountOf(part);
    running += amount;
    data.push({
      label: cumulative ? "Running total" : size === 1 ? part[0].name : part.length + " requests",
      value: cumulative ? running : amount,
      date: shortDate.format(new Date(part.at(-1).created)),
    });
  }
  return { data, size };
}

export function Activity({ cards }) {
  const [cumulative, setCumulative] = useState(false);
  const [point, setPoint] = useState(null);
  const { data, size } = useMemo(() => makeSeries(cards, cumulative), [cards, cumulative]);
  const fill = useId();
  const high = Math.max(1, ...data.map((p) => p.value));
  const increment = 10 ** Math.max(0, Math.floor(Math.log10(high)) - 1) * 5;
  const ceiling = Math.ceil(high / 4 / increment) * increment * 4;
  const x = (i) => (data.length < 2 ? 50 : (100 * i) / (data.length - 1));
  const y = (i) => 100 - (data[i].value / ceiling) * 100;
  const idx = point === null ? null : Math.min(point, data.length - 1);
  const current = data[idx];
  const label = (i) => {
    const value = ceiling * (1 - i / 4);
    return value >= 10000
      ? "$" + (value / 1000).toFixed(1) + "k"
      : "$" + value.toLocaleString("en-US");
  };
  const path = data
    .map((_, i) => {
      if (i === 0) return "M" + x(i) + " " + y(i);
      const mid = (x(i - 1) + x(i)) / 2;
      return "C" + mid + " " + y(i - 1) + " " + mid + " " + y(i) + " " + x(i) + " " + y(i);
    })
    .join(" ");
  return (
    <section className="ws-panel ws-activity">
      <div className="ws-panel-title">
        <h2>Requested payouts</h2>
        <div className="ws-toggle" role="group" aria-label="Chart display">
          {["Per payout", "Cumulative"].map((v, i) => (
            <button
              type="button"
              key={v}
              aria-pressed={cumulative === !!i}
              onClick={() => {
                setPoint(null);
                setCumulative(!!i);
              }}
            >
              {!i && size > 1 ? "Grouped" : v}
            </button>
          ))}
        </div>
      </div>
      <div className="ws-total">
        <Currency value={amountOf(cards)} />
      </div>
      <div className="ws-chart-caption">
        {cards.length} {cards.length === 1 ? "request" : "requests"} across all statuses
        {size > 1 && !cumulative && " · Groups of up to " + size}
      </div>
      {data.length ? (
        <div className="ws-chart">
          <div className="ws-plot">
            {[0, 1, 2, 3, 4].map((i) => (
              <div className="ws-guide" key={i} style={{ top: i * 25 + "%" }}>
                <span>{label(i)}</span>
              </div>
            ))}
            <svg
              key={cumulative ? 1 : 0}
              aria-hidden="true"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
            >
              <defs>
                <linearGradient id={fill} x1="0" x2="0" y1="0" y2="1">
                  <stop stopColor="#ff9f58" stopOpacity=".45" />
                  <stop offset=".6" stopColor="#eb7634" stopOpacity=".18" />
                  <stop offset="1" stopColor="#ff873b" stopOpacity=".015" />
                </linearGradient>
              </defs>
              {data.length > 1 && (
                <>
                  <path d={path + " L100 100 H0 Z"} fill={"url(#" + fill + ")"} />
                  <path
                    d={path}
                    fill="none"
                    stroke="#ffac70"
                    strokeWidth="2.6"
                    strokeLinecap="round"
                    vectorEffect="non-scaling-stroke"
                  />
                </>
              )}
            </svg>
            {data.map((p, i) => (
              <React.Fragment key={i}>
                {(data.length < 9 || idx === i || i === data.length - 1) && (
                  <span
                    className={"ws-point" + ((idx ?? data.length - 1) === i ? " selected" : "")}
                    style={{ top: y(i) + "%", left: x(i) + "%" }}
                  />
                )}
                {(i === 0 ||
                  i === data.length - 1 ||
                  (i % Math.ceil(data.length / 6) === 0 &&
                    i < data.length - 0.8 * Math.ceil(data.length / 6) &&
                    p.date !== data[i - 1].date &&
                    p.date !== data.at(-1).date)) && (
                  <span className="ws-axis" style={{ left: x(i) + "%" }}>
                    {p.date}
                  </span>
                )}
              </React.Fragment>
            ))}
            {current && (
              <div className="ws-cursor" style={{ left: x(idx) + "%" }}>
                <span
                  className={"ws-tooltip" + (x(idx) > 56 ? " left" : "")}
                  style={{ top: Math.min(y(idx), 61) + "%" }}
                >
                  {current.label} · {current.date}
                  <strong>{money(current.value)}</strong>
                </span>
              </div>
            )}
            <input
              type="range"
              aria-label="Inspect payout activity"
              min={0}
              max={data.length - 1}
              value={idx ?? data.length - 1}
              aria-valuetext={[
                data[idx ?? data.length - 1].label,
                data[idx ?? data.length - 1].date,
                money(data[idx ?? data.length - 1].value),
              ].join(", ")}
              onChange={(e) => setPoint(+e.target.value)}
              onFocus={() => setPoint((p) => p ?? data.length - 1)}
              onPointerMove={(e) => {
                if (e.pointerType === "mouse") {
                  const r = e.currentTarget.getBoundingClientRect();
                  setPoint(
                    Math.max(
                      0,
                      Math.min(
                        data.length - 1,
                        Math.round(((data.length - 1) * (e.clientX - r.x)) / r.width),
                      ),
                    ),
                  );
                }
              }}
              onPointerLeave={(e) => {
                if (e.pointerType === "mouse") setPoint(null);
              }}
              onBlur={() => setPoint(null)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setPoint(null);
              }}
            />
          </div>
        </div>
      ) : (
        <div className="empty-state">No payouts to chart yet.</div>
      )}
    </section>
  );
}

function PoolPreview({ pools }) {
  const [index, setIndex] = useState(0);
  const pool = pools[index];
  return (
    <section className="ws-panel ws-pool">
      <div className="ws-panel-title">
        <h2>
          Card pools <small>Preview</small>
        </h2>
        {pools.length > 1 && (
          <div className="ws-arrows">
            {[
              [-1, "Previous", ChevronLeft],
              [1, "Next", ChevronRight],
            ].map(([dir, label, Icon]) => (
              <button
                className="icon-button"
                key={label}
                aria-label={label + " card pool"}
                onClick={() => setIndex((i) => (i + dir + pools.length) % pools.length)}
              >
                <Icon size={16} />
              </button>
            ))}
          </div>
        )}
      </div>
      {pool ? (
        <div className="ws-card-wrap" key={pool.id} aria-live="polite">
          <PaymentCard
            name={pool.name.toUpperCase()}
            amount={pool.amount}
            variant={index}
            last4="••••"
          />
        </div>
      ) : (
        <div className="empty-state">No sample pools yet.</div>
      )}
      <div className="ws-pool-line">
        <span>
          <Layers size={15} />
          {pool?.available || 0} available
        </span>
        <Link to="/dashboard/pools" className="text-link">
          Manage pools <ArrowUpRight size={14} />
        </Link>
      </div>
    </section>
  );
}

function Budget({ state, pending }) {
  const { cards, policy } = state;
  const committed = reservedTotal(cards);
  const remaining = Math.max(0, policy.budget - committed);
  const pct = policy.budget > 0 ? Math.min(100, (100 * committed) / policy.budget) : 0;
  const delivered = cards.filter((c) => c.status === "Delivered");
  const waiting = cards.filter((c) => c.status === "Awaiting funds");
  const failed = cards.filter((c) => c.status === "Failed");
  return (
    <section className="ws-panel ws-budget">
      <div className="ws-panel-title">
        <h2>Workspace budget</h2>
        <Link aria-label="View spend policy" className="icon-button" to="/dashboard/settings">
          <Settings2 size={17} />
        </Link>
      </div>
      <div className="ws-utilization">
        <div className="ws-donut" style={{ "--share": pct + "%" }}>
          <span>{Number(pct.toFixed(1))}%</span>
        </div>
        <div>
          <div className="ws-budget-number">
            <Currency value={remaining} />
          </div>
          <p>Remaining of {money(policy.budget)}</p>
        </div>
      </div>
      <div className="ws-breakdown">
        {[
          [CheckCheck, "Delivered", delivered, "ledger", "green"],
          [Clock3, "Awaiting approval", pending, "approvals", "amber"],
          [CreditCard, "Awaiting funds", waiting, "cards", "blue"],
          [CircleAlert, "Failed", failed, "cards", "red"],
        ].map(([Icon, label, items, route, tone]) => (
          <Link
            to={pathTo(route)}
            search={route === "cards" ? { status: label } : {}}
            key={label}
            data-color={tone}
          >
            <Icon size={16} />
            <span>{label}</span>
            <small>{items.length}</small>
            <strong>{money(amountOf(items))}</strong>
          </Link>
        ))}
      </div>
      <p className="ws-budget-caption">
        {money(committed)} used or reserved, including pending and failed payouts.
      </p>
    </section>
  );
}

export function Overview({ state, pending, Orders, open }) {
  const recent = [...state.cards].sort((a, b) => b.created.localeCompare(a.created)).slice(0, 5);
  return (
    <>
      <div className="ws-overview">
        <Activity cards={state.cards} />
        <PoolPreview pools={state.pools} />
        <section className="ws-panel ws-recent">
          <div className="ws-panel-title">
            <h2>Recent payouts</h2>
            <Link className="text-link" to="/dashboard/cards">
              View all <ArrowUpRight size={14} />
            </Link>
          </div>
          {recent.length ? (
            <Orders cards={recent} onOpen={open} />
          ) : (
            <p className="notice">No payouts yet.</p>
          )}
        </section>
        <Budget state={state} pending={pending} />
      </div>
      <nav aria-label="Workspace shortcuts" className="ws-shortcuts">
        {[
          [FileSpreadsheet, "Bulk payouts", "bulk"],
          [ShieldCheck, "Review approvals", "approvals"],
          [Code2, "API and webhooks", "developers"],
        ].map(([Icon, title, key]) => (
          <Link to={pathTo(key)} key={key}>
            <Icon size={17} />
            {title}
            <ArrowRight size={15} />
          </Link>
        ))}
      </nav>
    </>
  );
}
