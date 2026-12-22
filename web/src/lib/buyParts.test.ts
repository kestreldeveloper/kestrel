import { expect, test } from "vitest";
import { estimate, orderSteps } from "../kestrel/live/BuyParts";
import type { Product } from "./api";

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

test("the estimate adds the catalogue's own rates and never rounds down", () => {
  expect(estimate(visa, 150, 5_000_000n)).toEqual({
    provider: 10_225_000n,
    kestrel: 75_000n,
    total: 15_300_000n,
  });
  expect(estimate(visa, 150, 5_000_001n).kestrel).toBe(75_001n);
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
