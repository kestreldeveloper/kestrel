import { describe, expect, it } from "vitest";
import type { Product } from "./api";
import { cardInfo, cardName, cardSummary } from "./cardInfo";

const product = (id: string, network: string, applePay = false) =>
  ({ id, network, region: "GLOBAL", applePay }) as Product;
const IDS = [
  "mastercard_online",
  "mastercard_537882",
  "mastercard_532604",
  "mastercard_5556",
  "visa_online",
];

describe("card words", () => {
  it("no two cards read the same, though four of them are Mastercards", () => {
    expect(new Set(IDS.map((id) => cardName(id))).size).toBe(IDS.length);
    expect(cardName("visa_online")).toBe("Visa, US online card (4746)");
  });
  it("Apple Pay follows the API, not the words here", () => {
    expect(cardSummary(product("visa_online", "visa"))).toMatch(/No Apple Pay\.$/);
    expect(cardSummary(product("visa_online", "visa", true))).not.toMatch(/Apple Pay/);
  });
  it("a card without words shows its network and region", () => {
    expect(cardInfo("constructor")).toBeNull();
    expect(cardName("new_card", "mastercard")).toBe("Mastercard");
    expect(cardSummary(product("new_card", "mastercard"))).toBe("Virtual prepaid, global");
  });
});
