// The pages the site has. Anything else is answered 404 (the not-found page still renders).
const PAGES = [
  "/",
  "/pricing",
  "/blog",
  "/waitlist",
  "/docs",
  "/developers",
  "/case-study",
  "/privacy",
  "/terms",
  "/checkout",
  "/order",
  "/card",
  "/status",
  "/contracts",
  "/dashboard",
];
export const GUIDES = [
  "provider-and-issuer",
  "first-payout",
  "bulk-payouts",
  "team-approvals",
  "card-rules",
  "payout-ledger",
];
export const WORKSPACE = [
  "overview",
  "cards",
  "bulk",
  "approvals",
  "pools",
  "ledger",
  "team",
  "developers",
  "settings",
  "support",
];

export function isSitePath(pathname: string): boolean {
  const p = pathname.replace(/\/$/, "") || "/";
  if (PAGES.includes(p)) return true;
  const [, page, id, ...rest] = p.split("/");
  if (!id) return false;
  if (page === "dashboard") return WORKSPACE.includes(id);
  if (rest.length) return false;
  return page === "order" || (page === "blog" && GUIDES.includes(id));
}
