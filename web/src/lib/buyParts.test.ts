import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { CardTerms, estimate, loadEstimate, orderSteps } from "../kestrel/live/BuyParts";
import { siteUrl, SOCIAL_CARD } from "../config";
import type { Product } from "./api";
import { expiryText } from "./cardInfo";

const visa: Product = {
  id: "visa_online",
  network: "visa",
  region: "GLOBAL",
  minUsdMicros: "5000000",
  maxUsdMicros: "1000000000",
  feeBps: 250,
  feeFlatMicros: "10100000",
  applePay: false,
  expiryMonths: 24,
};

test("the estimate is within a cent of what the two quotes ask", () => {
  expect(estimate(visa, 150, 5_000_000n)).toEqual({
    provider: 10_230_000n,
    kestrel: 75_000n,
    total: 15_305_000n,
  });
  // the server: a 10.00 issue fee, then (amount + 0.10) / (1 - 2.5%) in whole cents for the load
  for (let usd = 5n; usd <= 1000n; usd++) {
    const amount = usd * 1_000_000n;
    const load = (((amount + 100_000n) * 10_000n + 97_499_999n) / 97_500_000n) * 10_000n;
    const over = estimate(visa, 150, amount).provider - (10_000_000n + load - amount);
    expect(over >= -10_000n && over <= 10_000n).toBe(true);
  }
  expect(estimate(visa, 150, 5_000_001n).kestrel).toBe(75_001n);
});

test("a load is estimated right whatever the issue invoice was", () => {
  const product = { ...visa, loadFeeFlatMicros: "100000" };
  for (const providerFeeMicros of ["10000000", "10100000"])
    for (let usd = 5n; usd <= 1000n; usd += 5n) {
      const amount = usd * 1_000_000n;
      const load = (((amount + 100_000n) * 10_000n + 97_499_999n) / 97_500_000n) * 10_000n;
      const paid = {
        providerFeeMicros,
        kestrelFeeMicros: estimate(visa, 150, amount).kestrel.toString(),
      };
      const over = loadEstimate(product, 150, amount, paid) - load;
      expect(over >= -10_000n && over <= 10_000n).toBe(true);
    }
  // an API that does not say what a load pays
  expect(
    loadEstimate({ ...visa, feeBps: 0 }, 150, 50_000_000n, {
      providerFeeMicros: "10000000",
      kestrelFeeMicros: "750000",
    }),
  ).toBe(50_100_000n);
});

test("an order's steps follow its status, and an order off the usual path has none", () => {
  const order = (status: string, more = {}) => orderSteps({ status, topupRequired: true, ...more });
  expect(order("built")?.done).toBe(0);
  expect(order("bridged")?.done).toBe(2);
  expect(order("issued")).toMatchObject({ done: 3, steps: { length: 4 } });
  expect(order("fulfilled")?.done).toBe(4);
  expect(order("bridged", { leg: "topup" })).toMatchObject({ done: 2, steps: { length: 3 } });
  for (const s of ["refunded", "expired", "review", "something_new"]) expect(order(s)).toBeNull();
});

test("the card terms show the Provider's rules as they are, and say so when there are none", () => {
  const html = (product: Product) => renderToStaticMarkup(createElement(CardTerms, { product }));
  const rules = "Online use only. Bank fees come from the card balance (cross-border 1 to 2%).";
  expect(html({ ...visa, rules })).toContain(rules);
  expect(html({ ...visa, rules })).not.toContain("before you pay");
  // the answer of an older API
  expect(html(visa)).toMatch(/could not be shown\. Ask support before\s+you pay/);
});

test("the lifetime is stated for the card it was read on, and not promised for the others", () => {
  expect(expiryText(visa)).toBe("24 months after issue");
  expect(expiryText({ ...visa, network: "mastercard" })).toBe("The date comes with the card");
  const html = renderToStaticMarkup(
    createElement(CardTerms, { product: { ...visa, network: "mastercard" } }),
  );
  expect(html).not.toContain("24 months");
});

test("link previews get a full address for the picture, with or without VITE_SITE_URL", () => {
  expect(SOCIAL_CARD).toBe("https://get-kestrel.com/brand/kestrel-social.png");
  expect(siteUrl("")).toBe("https://get-kestrel.com");
  expect(siteUrl("https://x.test/")).toBe("https://x.test");
});
