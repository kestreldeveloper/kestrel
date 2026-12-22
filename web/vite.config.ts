import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { nitro } from "nitro/vite";
import { checkLaunchBuild, siteHeaders } from "./site-headers";

export default defineConfig(({ command, mode }) => {
  // VITE_* from .env files and the process; SITE_LAUNCHED only from the process (the Vercel project environment).
  const env = {
    ...loadEnv(mode, process.cwd(), "VITE_"),
    SITE_LAUNCHED: process.env["SITE_LAUNCHED"],
  };
  if (command === "build") checkLaunchBuild(env);
  return {
    plugins: [
      tailwindcss(),
      tanstackStart({ server: { entry: "server" } }),
      react(),
      // Node server locally; on Vercel nitro detects the platform and writes .vercel/output, where these route rules
      // become CDN headers for every page and static file.
      ...(command === "build"
        ? [nitro({ routeRules: { "/**": { headers: siteHeaders(env) } } })]
        : []),
    ],
    server: { port: 5190, strictPort: true },
    resolve: {
      tsconfigPaths: true,
      alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
      dedupe: ["react", "react-dom", "@tanstack/react-router", "@tanstack/react-query"],
    },
  };
});
