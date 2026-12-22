import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { LEGAL_CONTACT, privacy, terms } from "../kestrel/legal";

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
  test("the database has no column for a full card number, security code or expiry", () => {
    expect(app("db/schema.ts")).not.toMatch(/text\('(pan|cvv|cvc|card_number|expiry)/);
  });
  test("no analytics or advertising script is loaded", () => {
    const pkg = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    expect(pkg).not.toMatch(/analytics|gtag|posthog|segment|mixpanel|plausible/i);
  });
});
