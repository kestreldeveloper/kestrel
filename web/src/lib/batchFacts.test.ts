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
  expect(LIMITS).toEqual({
    batchRows: value("BATCH_MAX_ROWS"),
    walletCards: value("VELOCITY_CARDS_PER_DAY"),
    walletUsd: value("VELOCITY_USD_PER_DAY") / 1e6,
    emailCards: value("VELOCITY_CARDS_PER_EMAIL_DAY"),
    networkCards: value("VELOCITY_CARDS_PER_IP_DAY"),
    orgCards: value("VELOCITY_CARDS_PER_ORG_DAY"),
  });
  expect(DAILY_LIMITS).toContain("10 cards and $2,000 per paying wallet");
  expect(DAILY_LIMITS).toContain("The Provider’s own daily limit can be lower");
});
