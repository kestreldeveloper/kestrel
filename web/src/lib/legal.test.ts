import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { RPC_HOSTS } from "../../site-headers";
import { LEGAL_CONTACT, privacy, terms } from "../kestrel/legal";
import { wagmiConfig } from "./wagmi";

const text = (d: typeof terms) => [d.intro, ...d.sections.flatMap((s) => s.body)].join("\n");
const app = (p: string) => readFileSync(new URL(`../../../app/src/${p}`, import.meta.url), "utf8");

describe("terms and privacy", () => {
  test("no preview wording or placeholder is left, and both name the contact address", () => {
    for (const d of [terms, privacy]) {
      expect(text(d)).not.toMatch(/preview|TODO|TBD|lorem|sample|\[[^\]]*\]/i);
      expect(text(d)).toContain(LEGAL_CONTACT);
      expect(new Set(d.sections.map((s) => s.heading)).size).toBe(d.sections.length);
    }
  });
  test("the terms name the operator and the country of the servers", () => {
    expect(text(terms)).toContain("mean Kestrel, the operator of this service");
    expect(text(terms)).toContain("are in Lithuania");
  });
  test("the policy says the recipient's email goes to the card Provider, and the code does send it", () => {
    expect(text(privacy)).toContain("The card Provider receives the recipient’s email address");
    expect(app("modules/provider/izipay.ts")).toContain("cardholder_email: email");
  });
  test("the email of a single order is erased once the link is sent or the order ends", () => {
    expect(text(privacy)).toContain(
      "until the card link has been sent or the order ends without a card",
    );
    const src = app("modules/delivery/service.ts");
    expect(src).toMatch(/\.set\(\{ emailEnc: null \}\)/);
    expect(src).toMatch(/sentAt: [^}]*emailEnc: null/);
  });
  test("the policy and the server agree on when the emails of an unpaid bulk order are deleted", () => {
    const days = /UNPAID_EMAIL_DAYS = (\d+)/.exec(app("modules/batches/service.ts"))?.[1];
    expect(text(privacy)).toContain(`within ${days} days of its upload, its emails are deleted`);
  });
  test("the policy names every blockchain server the browser contacts, and what it can see", () => {
    const urls = wagmiConfig.chains.map((c) => c.rpcUrls.default.http[0]);
    expect(urls.map((u) => new URL(u).origin).sort()).toEqual([...RPC_HOSTS].sort());
    for (const u of urls) expect(text(privacy)).toContain(new URL(u).host);
    expect(text(privacy)).toContain("can see your IP address and the wallet address");
  });
  test("the policy covers the cardholder name, which checkout asks for and nothing stores or forwards", () => {
    const checkout = readFileSync(new URL("../kestrel/live/Checkout.tsx", import.meta.url), "utf8");
    expect(checkout).toContain("cardholderName: name.trim()");
    expect(text(privacy)).toContain("At checkout we also ask for the cardholder’s name");
    expect(text(privacy)).toContain("We do not save it with the order");
    expect(app("db/schema.ts")).not.toMatch(/cardholder/i);
    expect(app("modules/provider/izipay.ts")).not.toMatch(/cardholderName|cardholder_name/);
  });
  test("the database has no column for a full card number, security code or expiry", () => {
    expect(app("db/schema.ts")).not.toMatch(/text\('(pan|cvv|cvc|card_number|expiry)/);
  });
  test("no analytics or advertising script is loaded", () => {
    const pkg = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    expect(pkg).not.toMatch(/analytics|gtag|posthog|segment|mixpanel|plausible/i);
  });
});
