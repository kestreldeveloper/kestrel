import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { DAILY_LIMITS, LIMITS } from "./batchFacts";

const app = (p: string) => readFileSync(new URL(`../../../app/src/${p}`, import.meta.url), "utf8");

test("the limits the site states are the defaults of the server", () => {
  const src = app("config.ts");
  const value = (name: string) =>
    Number(
      new RegExp(`^  ${name}: .*\\.default\\(([\\d_]+)n?\\),$`, "m")
        .exec(src)?.[1]
        .replace(/_/g, ""),
    );
  const day = value("IZIPAY_DAILY_CARD_LIMIT");
  const share = (who: string) => Math.floor((day * value(`IZIPAY_DAILY_SHARE_${who}_PCT`)) / 100);
  expect(LIMITS).toEqual({
    batchRows: value("BATCH_MAX_ROWS"),
    walletCards: value("VELOCITY_CARDS_PER_DAY"),
    walletUsd: value("VELOCITY_USD_PER_DAY") / 1e6,
    emailCards: value("VELOCITY_CARDS_PER_EMAIL_DAY"),
    dayCards: day,
    newBuyerCards: Math.min(share("NET"), share("NET48"), value("VELOCITY_CARDS_PER_IP_DAY")),
    paidOrgCards: Math.min(share("PAID_ORG"), value("VELOCITY_CARDS_PER_ORG_DAY")),
  });
  expect(DAILY_LIMITS).toContain("10 cards and $2,000 per paying wallet");
  expect(DAILY_LIMITS).toContain(
    "5 cards per network for a first order and 25 for an organization that has paid before",
  );
});
