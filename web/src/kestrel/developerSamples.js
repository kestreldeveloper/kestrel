// Code samples of /developers. Each one mirrors the server: change them together with app/src.

export function samples(api, sandboxApi) {
  return {
    readCurl: `curl "${api}/v1/ledger" \\
  -H "Authorization: Bearer $KESTREL_API_KEY"`,

    readTs: `const res = await fetch("${api}/v1/ledger", {
  headers: { authorization: \`Bearer \${process.env.KESTREL_API_KEY}\` },
});
const body = await res.json();
if (!res.ok) throw new Error(\`\${body.error.code}: \${body.error.message}\`);
console.log(body.orgId, body.rows.length);`,

    readPy: `import json, os, urllib.request

req = urllib.request.Request(
    "${api}/v1/ledger",
    headers={"Authorization": f"Bearer {os.environ['KESTREL_API_KEY']}"},
)
with urllib.request.urlopen(req) as res:
    body = json.load(res)
print(body["orgId"], len(body["rows"]))`,

    catalog: `curl "${api}/v1/catalog"`,

    order: `curl -X POST "${api}/v1/orgs/$KESTREL_ORG_ID/checkout/quote" \\
  -H "Authorization: Bearer $KESTREL_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "buyer": "YOUR_PAYING_ADDRESS",
    "productId": "PRODUCT_ID_FROM_CATALOG",
    "amountUsd": "50.00",
    "recipientEmail": "alex@example.com",
    "payWith": "USDG"
  }'`,

    answer: `{
  "orderId": "ord_…",
  "status": "built",
  "lockedUntil": "…",
  "fees": {
    "cardMicros": "50000000",
    "providerFeeMicros": "…",
    "relayFeeMicros": "…",
    "kestrelFeeMicros": "…",
    "totalMicros": "…",
    "maxTotalMicros": "…"
  },
  "pay": { "asset": "USDG", "amount": "…", "decimals": 6 },
  "depositId": "0x…",
  "calls": [{ "to": "0x…", "data": "0x…", "value": "0" }],
  "orgId": "org_…"
}`,

    checkTs: `import { verifyOrder } from "kestrel-cards-sdk";

// order: the answer above. buyer: the address you sent.
// feeSafe: copy it from the repository into your code, never from an API answer.
const lines = verifyOrder(order, buyer, feeSafe, {
  cardMicros: 50_000_000n,
  asset: "USDG",
});
// throws DecodeRefused if a call is not what you asked for`,

    checkPy: `from kestrel import verify_order

lines = verify_order(order, buyer, fee_safe, card_micros=50_000_000, asset="USDG")
# raises DecodeRefused if a call is not what you asked for`,

    submitted: `curl -X POST "${api}/v1/checkout/$ORDER_ID/submitted" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: $(uuidgen)" \\
  -d '{ "txHashes": ["0xYOUR_TRANSACTION_HASH"] }'`,

    error: `{
  "error": {
    "code": "FORBIDDEN",
    "message": "This API key needs the orders:write scope for this."
  }
}`,

    sandboxKey: `curl -X POST "${sandboxApi}/v1/sandbox/keys" \\
  -H "Content-Type: application/json" \\
  -d '{ "name": "My app" }'`,

    sandboxOrder: `curl -X POST "${sandboxApi}/v1/sandbox/orders" \\
  -H "Authorization: Bearer $KESTREL_TEST_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "buyer": "YOUR_PAYING_ADDRESS",
    "productId": "PRODUCT_ID_FROM_CATALOG",
    "amountUsd": "50.00",
    "recipientEmail": "alex@example.com"
  }'`,

    sandboxMove: `curl -X POST "${sandboxApi}/v1/sandbox/orders/$ORDER_ID/move" \\
  -H "Authorization: Bearer $KESTREL_TEST_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{ "step": "pay" }'`,

    webhookJs: `import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const secret = process.env.KESTREL_WEBHOOK_SECRET; // the whole whsec_... string

function verify(header, rawBody, now = Math.floor(Date.now() / 1000)) {
  const parts = String(header ?? "").split(",").map((part) => part.split("="));
  const t = parts.find(([key]) => key === "t")?.[1] ?? "";
  if (!/^\\d{1,12}$/.test(t) || Math.abs(now - Number(t)) > 300) return false;
  const want = createHmac("sha256", secret).update(\`\${t}.\`).update(rawBody).digest();
  return parts.some(
    ([key, value]) =>
      key === "v1" &&
      /^[0-9a-f]{64}$/.test(value ?? "") &&
      timingSafeEqual(Buffer.from(value, "hex"), want),
  );
}

createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks); // verify these bytes, before any JSON parsing
  if (!verify(req.headers["kestrel-signature"], raw)) return res.writeHead(400).end();
  const event = JSON.parse(raw);
  // skip an event.id you have already handled, then queue the work
  console.log(event.id, event.type);
  res.writeHead(200).end();
}).listen(8080);`,

    webhookPy: `import hashlib, hmac, time


def verify(secret: str, header: str, raw_body: bytes, now: int | None = None) -> bool:
    parts = [p.split("=", 1) for p in (header or "").split(",") if "=" in p]
    t = next((v for k, v in parts if k == "t"), "")
    now = int(time.time()) if now is None else now
    if not t.isdecimal() or abs(now - int(t)) > 300:
        return False
    message = t.encode() + b"." + raw_body
    want = hmac.new(secret.encode(), message, hashlib.sha256).hexdigest().encode()
    return any(k == "v1" and hmac.compare_digest(v.encode(), want) for k, v in parts)`,
  };
}
