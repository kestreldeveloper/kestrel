export const catalog = [
  {
    id: "prod_mc_online_5378",
    network: "Mastercard",
    bin: "5378",
    label: "Online card",
    description: "Ads and any online payment worldwide. No Apple Pay.",
    min: 10,
    max: 1000,
    notes: "Non-reloadable. Issued instantly.",
  },
  {
    id: "prod_mc_online_537882",
    network: "Mastercard",
    bin: "537882",
    label: "Mastercard Online",
    description: "Online payments and subscriptions. No Apple Pay.",
    min: 10,
    max: 1000,
    notes: "Non-reloadable. Issued instantly.",
  },
  {
    id: "prod_mc_online_532604",
    network: "Mastercard",
    bin: "532604",
    label: "Mastercard Online",
    description: "Online payments and subscriptions. No Apple Pay.",
    min: 10,
    max: 1000,
    notes: "Non-reloadable. Issued instantly.",
  },
  {
    id: "prod_mc_ai_ads",
    network: "Mastercard",
    bin: "5556",
    label: "AI and ads card",
    description: "US Mastercard, only for AI subscriptions and ads. No Apple Pay.",
    min: 10,
    max: 1000,
    notes: "Non-reloadable. Issued instantly.",
  },
  {
    id: "prod_visa_us_online",
    network: "Visa",
    bin: "4746",
    label: "US online card",
    tag: "Best for AI",
    description: "Made for AI subscriptions, ads and US online payments. No Apple Pay.",
    min: 10,
    max: 1000,
    notes: "Non-reloadable. Issued instantly.",
  },
];
export const STORAGE_KEY = "kestrel-workspace-v1";
export const sampleCSV =
  "email,name,amount,costCenter,memo\nalex@example.com,Alex Lee,250,Studio,September project\njamie@example.com,Jamie Chen,250,Studio,September project\nsam@example.com,Sam Rivera,250,Studio,September project";
export const money = (n) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(Number(n) || 0);
export const id = (prefix) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
export function initialWorkspace() {
  return {
    version: 1,
    org: "Studio workspace",
    policy: { cap: 1000, budget: 10000, threshold: 500 },
    cards: [
      {
        id: "ord_studio01",
        name: "Alex Lee",
        email: "alex@example.com",
        amount: 250,
        costCenter: "Studio",
        memo: "September project",
        status: "Delivered",
        last4: "2048",
        variant: 0,
        created: "2026-09-27T10:00:00Z",
      },
      {
        id: "ord_studio02",
        name: "Jamie Chen",
        email: "jamie@example.com",
        amount: 250,
        costCenter: "Studio",
        memo: "September project",
        status: "Delivered",
        last4: "5821",
        variant: 1,
        created: "2026-09-27T10:02:00Z",
      },
      {
        id: "ord_studio03",
        name: "Sam Rivera",
        email: "sam@example.com",
        amount: 500,
        costCenter: "Community",
        memo: "Workshop rewards",
        status: "Pending approval",
        last4: "",
        variant: 2,
        created: "2026-09-28T11:00:00Z",
      },
      {
        id: "ord_studio04",
        name: "Taylor Morgan",
        email: "taylor@example.com",
        amount: 150,
        costCenter: "Events",
        memo: "Event allowance",
        status: "Awaiting funds",
        last4: "",
        variant: 0,
        created: "2026-09-28T12:00:00Z",
      },
      {
        id: "ord_studio05",
        name: "Casey Park",
        email: "casey@example.com",
        amount: 100,
        costCenter: "Studio",
        memo: "Design review",
        status: "Delivered",
        last4: "9137",
        variant: 2,
        created: "2026-09-29T08:00:00Z",
      },
      {
        id: "ord_studio06",
        name: "Jordan Ellis",
        email: "jordan@example.com",
        amount: 200,
        costCenter: "Partners",
        memo: "Affiliate reward",
        status: "Failed",
        last4: "",
        variant: 1,
        created: "2026-09-29T09:00:00Z",
      },
    ],
    batches: [],
    pools: [
      { id: "pool_studio", name: "Studio rewards", amount: 250, available: 8 },
      { id: "pool_events", name: "Event allowances", amount: 100, available: 12 },
    ],
    team: [
      { id: "member_1", name: "You", email: "owner@example.com", role: "Owner" },
      { id: "member_2", name: "Morgan Reed", email: "morgan@example.com", role: "Approver" },
      { id: "member_3", name: "Alex Chen", email: "buyer@example.com", role: "Buyer" },
    ],
    keys: [],
    webhook: "",
    events: [{ id: "evt_seed", text: "Sample workspace created", at: "2026-09-30T00:00:00Z" }],
  };
}
export function readWorkspace() {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    if (data?.version === 1 && Array.isArray(data.cards) && data.policy) return data;
  } catch {}
  return initialWorkspace();
}
export function event(text) {
  return { id: id("evt"), text, at: new Date().toISOString() };
}
export function reservedTotal(cards) {
  return cards
    .filter((x) => !["Rejected", "Refunded", "Cancelled"].includes(x.status))
    .reduce((s, x) => s + Number(x.amount), 0);
}
export function validatePayout(data, policy, cards = []) {
  if (!data.name?.trim()) return "Enter the cardholder’s name.";
  if (!/^\S+@\S+\.\S+$/.test(data.email || "")) return "Enter a valid recipient email.";
  const amount = Number(data.amount);
  if (
    !Number.isFinite(amount) ||
    amount < 25 ||
    amount > 1000 ||
    Math.abs(Math.round(amount * 100) - amount * 100) > 1e-6
  )
    return "Enter a value from $25 to $1,000, with up to two decimal places.";
  if (amount > Number(policy.cap))
    return `This payout exceeds the ${money(policy.cap)} per-card cap.`;
  if (reservedTotal(cards) + amount > Number(policy.budget))
    return "This payout would exceed the workspace budget.";
  return "";
}
// CSV reader supports quoted commas, escaped quotes and CRLF; reports malformed quotes.
export function parseCSV(text, policy = { cap: 1000, budget: 10000 }) {
  if (!text.trim()) return { rows: [], error: "Add a CSV or paste recipient rows." };
  const table = [];
  let row = [],
    cell = "",
    quoted = false,
    afterQuote = false;
  const input = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quoted) {
      if (c === '"' && input[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
        afterQuote = true;
      } else cell += c;
    } else if (c === '"' && !cell) {
      quoted = true;
    } else if (c === ",") {
      row.push(cell);
      cell = "";
      afterQuote = false;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && input[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((x) => x.trim())) table.push(row);
      row = [];
      cell = "";
      afterQuote = false;
    } else {
      if (afterQuote && c.trim())
        return { rows: [], error: "Unexpected text after a quoted field." };
      cell += c;
    }
  }
  if (quoted) return { rows: [], error: "An opening quote has no closing quote." };
  row.push(cell);
  if (row.some((x) => x.trim())) table.push(row);
  const headers = (table.shift() || []).map((x) =>
    x
      .trim()
      .toLowerCase()
      .replace(/^cost_center$/, "costcenter"),
  );
  if (!["email", "name", "amount"].every((x) => headers.includes(x)))
    return { rows: [], error: "CSV must include email, name, and amount headers." };
  if (new Set(headers).size !== headers.length)
    return { rows: [], error: "CSV headers must be unique." };
  const seen = new Set();
  const rows = table.map((cells, i) => {
    const get = (h) => (cells[headers.indexOf(h)] || "").trim();
    const data = {
      email: get("email").toLowerCase(),
      name: get("name"),
      amount: Number(get("amount")),
      costCenter: get("costcenter") || "General",
      memo: get("memo"),
      design: get("design"),
      row: i + 2,
    };
    let error =
      cells.length !== headers.length
        ? "Column count does not match the header."
        : validatePayout(data, policy);
    if (seen.has(data.email)) error = "Duplicate recipient email.";
    seen.add(data.email);
    return { ...data, error };
  });
  if (rows.length > 500)
    return { rows: [], error: "Keep each sandbox batch to 500 recipients or fewer." };
  return { rows, error: rows.length ? "" : "The CSV has headers but no recipients." };
}
export function ledgerRows(cards) {
  return cards
    .filter((c) => ["Delivered", "Refunded"].includes(c.status))
    .map((c) => ({
      orderId: c.id,
      recipient: c.email,
      cardholder: c.name,
      faceValue: c.amount,
      asset: "USDG",
      network: "Robinhood Chain (sample)",
      status: c.status,
      costCenter: c.costCenter,
      memo: c.memo,
      cardLast4: c.last4,
      created: c.created,
    }));
}
/**
 * One CSV cell. Text that a spreadsheet would run as a formula gets a leading apostrophe, so it opens as text; a plain
 * number such as -12.50 stays a number. Memos and cost centers are typed by members, so any cell can hold one.
 */
function csvCell(x) {
  const v = String(x ?? "");
  const formula = /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v);
  return '"' + (formula ? "'" : "") + v.replaceAll('"', '""') + '"';
}
export function toCSV(rows) {
  if (!rows.length) return "";
  const headers = Object.keys(rows[0]);
  return [
    headers.map(csvCell).join(","),
    ...rows.map((r) => headers.map((h) => csvCell(r[h])).join(",")),
  ].join("\r\n");
}
