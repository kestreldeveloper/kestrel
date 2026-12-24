import type { Product } from "./api";

/** What a buyer needs to tell two cards of the same network apart. The API stays the source of prices and limits. */
export type CardInfo = { label: string; bin: string; description: string; tag?: string };

const CARDS: Record<string, CardInfo> = {
  mastercard_online: {
    label: "Online card",
    bin: "5378",
    description: "Ads and any online payment worldwide.",
  },
  mastercard_537882: {
    label: "Mastercard Online",
    bin: "537882",
    description: "Online payments and subscriptions.",
  },
  mastercard_532604: {
    label: "Mastercard Online",
    bin: "532604",
    description: "Online payments and subscriptions.",
  },
  mastercard_5556: {
    label: "AI and ads card",
    bin: "5556",
    description: "US Mastercard, only for AI subscriptions and ads.",
  },
  visa_online: {
    label: "US online card",
    bin: "4746",
    tag: "Best for AI",
    description: "Made for AI subscriptions, ads and US online payments.",
  },
};

/** null for a product this site has no words for: the page then shows its network and region. */
export const cardInfo = (id: string): CardInfo | null =>
  Object.hasOwn(CARDS, id) ? (CARDS[id] ?? null) : null;

export const networkName = (network: string) =>
  /mastercard/i.test(network) ? "Mastercard" : /visa/i.test(network) ? "Visa" : network;

/** One line that names a card in a table or a list, e.g. "Visa, US online card (4746)". */
export function cardName(id: string, network: string = id): string {
  const info = cardInfo(id);
  return info ? `${networkName(network)}, ${info.label} (${info.bin})` : networkName(network);
}

/** The text under a card's name in the picker. */
export function cardSummary(p: Product): string {
  const info = cardInfo(p.id);
  if (!info) return `Virtual prepaid, ${p.region === "GLOBAL" ? "global" : p.region}`;
  return p.applePay ? info.description : `${info.description} No Apple Pay.`;
}

/** Only the Visa's lifetime was read on a live card, so no number is promised for the others. */
export const expiryText = (p: { network: string; expiryMonths: number }) =>
  p.network === "visa" ? `${p.expiryMonths} months after issue` : "The date comes with the card";
