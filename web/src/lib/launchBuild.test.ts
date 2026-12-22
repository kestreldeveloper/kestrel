import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfigFromFile } from "vite";

const root = fileURLToPath(new URL("../..", import.meta.url));
const SAFE = "0x3333333333333333333333333333333333333333";
/** The site's own vite.config.ts, resolved as `vite build` (or `vite dev`) resolves it. */
const load = (command: "build" | "serve", launched: string, feeSafe: string) => {
  vi.stubEnv("SITE_LAUNCHED", launched);
  vi.stubEnv("VITE_FEE_SAFE", feeSafe);
  return loadConfigFromFile({ command, mode: "production" }, "vite.config.ts", root, "silent");
};
afterEach(() => vi.unstubAllEnvs());

it("stops a launched build that has no usable fee Safe", async () => {
  for (const safe of ["", "0x33", "not an address"])
    await expect(load("build", "1", safe), safe).rejects.toThrow(/VITE_FEE_SAFE/);
  await expect(load("build", "1", SAFE)).resolves.toBeTruthy();
});

it("lets previews, local builds and the dev server run without one", async () => {
  await expect(load("build", "", "")).resolves.toBeTruthy();
  await expect(load("build", "0", "")).resolves.toBeTruthy();
  await expect(load("serve", "1", "")).resolves.toBeTruthy();
});
