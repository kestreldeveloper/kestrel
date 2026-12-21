import React from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowUpRight,
  Check,
  CheckCheck,
  Clock3,
  FileSpreadsheet,
  ShieldCheck,
  ChevronRight,
} from "lucide-react";
import { Button } from "./components.jsx";
import { money } from "./workspace.js";

const total = (items) => items.reduce((sum, c) => sum + Number(c.amount), 0);
const date = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

export function Approvals({ state, role, pending, canApprove, changeStatus, update, open }) {
  const batches = state.batches
    .map((batch) => ({ ...batch, cards: pending.filter((c) => c.batchId === batch.id) }))
    .filter((b) => b.cards.length);
  const singles = pending.filter((c) => !c.batchId);
  const count = batches.length + singles.length;
  function decideBatch(id, approve) {
    update(
      (s) => ({
        ...s,
        cards: s.cards.map((c) =>
          c.batchId === id && c.status === "Pending approval"
            ? { ...c, status: approve ? "Awaiting funds" : "Rejected" }
            : c,
        ),
      }),
      approve ? "Sample batch approved. Awaiting funding." : "Sample batch rejected",
    );
  }
  return (
    <div className="approval-desk">
      <div className="approval-summary">
        <section className="ws-panel pending-value">
          <h2>
            <Clock3 size={17} />
            Awaiting approval
          </h2>
          <div className="ws-total">{money(total(pending))}</div>
          <p>
            {count} {count === 1 ? "request" : "requests"} for {pending.length}{" "}
            {pending.length === 1 ? "recipient" : "recipients"}
          </p>
        </section>
        <section className="ws-panel approval-rule">
          <div className="ws-panel-title">
            <h2>
              <ShieldCheck size={17} />
              Approval threshold
            </h2>
            <Link to="/dashboard/settings" className="text-link">
              {role === "Owner" ? "Edit policy" : "View policy"} <ArrowUpRight size={14} />
            </Link>
          </div>
          <div className="ws-total">{money(state.policy.threshold)}</div>
          <p>Orders and batch totals at or above this amount need approval.</p>
        </section>
      </div>
      <section className="ws-panel approval-queue">
        <div className="ws-panel-title">
          <h2>
            Pending requests <span>{count}</span>
          </h2>
        </div>
        {batches.map((b) => (
          <article className="approval-card" key={b.id}>
            <div className="review-icon">
              <FileSpreadsheet size={19} />
            </div>
            <div className="approval-who">
              <h3>{b.name}</h3>
              <p>{b.cards.length} recipients · Review as one batch</p>
              <details>
                <summary>View recipients</summary>
                {b.cards.map((c) => (
                  <button type="button" key={c.id} onClick={() => open(c.id)}>
                    {c.name} · {money(c.amount)}
                    <ChevronRight size={13} />
                  </button>
                ))}
              </details>
            </div>
            <div className="review-total">
              {money(total(b.cards))}
              <small>{date.format(new Date(b.cards[0].created))}</small>
            </div>
            <div className="approval-actions">
              <Button subtle disabled={!canApprove} onClick={() => decideBatch(b.id, false)}>
                Reject batch
              </Button>
              <Button disabled={!canApprove} onClick={() => decideBatch(b.id, true)}>
                Approve batch <Check size={14} />
              </Button>
            </div>
          </article>
        ))}
        {singles.map((c) => (
          <article className="approval-card" key={c.id}>
            <div className="review-icon">
              {c.name
                .trim()
                .split(/\s+/)
                .map((t) => t[0])
                .join("")
                .slice(0, 2)
                .toUpperCase()}
            </div>
            <div className="approval-who">
              <button className="review-name" onClick={() => open(c.id)}>
                {c.name}
                <ChevronRight size={14} />
              </button>
              <p>{c.email}</p>
            </div>
            <div className="review-purpose">
              {c.memo || "Prepaid payout"}
              <small>{c.costCenter}</small>
            </div>
            <div className="review-total">
              {money(c.amount)}
              <small>{date.format(new Date(c.created))}</small>
            </div>
            <div className="approval-actions">
              <Button
                subtle
                disabled={!canApprove}
                onClick={() => changeStatus(c.id, "Rejected", "Request rejected")}
              >
                Reject
              </Button>
              <Button
                disabled={!canApprove}
                onClick={() =>
                  changeStatus(c.id, "Awaiting funds", "Request approved. Awaiting sample funding.")
                }
              >
                Approve <Check size={14} />
              </Button>
            </div>
          </article>
        ))}
        {!count && (
          <div className="empty-queue">
            <CheckCheck size={23} />
            <h3>You’re all caught up.</h3>
            <p>Requests that meet your threshold will appear here.</p>
            <Link className="text-link" to="/dashboard/cards">
              See all payouts <ArrowUpRight size={14} />
            </Link>
          </div>
        )}
        <div className="review-note">
          <ShieldCheck size={16} />
          <span>
            Viewing as {role}. Owners and approvers can review requests. Approval moves a payout to
            awaiting funds.
          </span>
        </div>
      </section>
    </div>
  );
}
