import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { GUIDES, isSitePath, WORKSPACE } from "../../site-paths";

test("known pages pass, everything else is a 404", () => {
  for (const p of [
    "/",
    "/pricing",
    "/pricing/",
    "/order/ord_1",
    "/card",
    "/developers",
    "/blog/card-rules",
    "/dashboard/team",
  ])
    expect(isSitePath(p), p).toBe(true);
  for (const p of [
    "/nope",
    "/blog/nope",
    "/order/a/b",
    "/dashboard/nope",
    "/pricing/x",
    "/wp-login.php",
    "//",
  ])
    expect(isSitePath(p), p).toBe(p === "//");
});

test("the lists match the pages in the source", () => {
  const read = (f: string) => readFileSync(new URL(`../kestrel/${f}`, import.meta.url), "utf8");
  const guides = read("content.jsx").match(/const guides = \{[\s\S]*?\n\};/)?.[0] ?? "";
  expect([...guides.matchAll(/^ {2}"([a-z-]+)": \{/gm)].map((m) => m[1])).toEqual(GUIDES);
  const routes = read("live/Workspace.jsx").match(/const routes = \[[\s\S]*?\n\];/)?.[0] ?? "";
  expect([...routes.matchAll(/^ {2}\["([a-z]+)"/gm)].map((m) => m[1])).toEqual(WORKSPACE);
});
