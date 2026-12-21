import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import { robotsTxt, siteHeaders, type SiteEnv } from "../site-headers";
import { isSitePath } from "../site-paths";

const env = (): SiteEnv => ({
  SITE_LAUNCHED: process.env["SITE_LAUNCHED"],
  VITE_API_URL: import.meta.env.VITE_API_URL,
  VITE_WC_PROJECT_ID: import.meta.env.VITE_WC_PROJECT_ID,
});

/** The same headers the build puts on static files, on every server-rendered response too. */
function withSiteHeaders(response: Response): Response {
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(siteHeaders(env()))) out.headers.set(k, v);
  return out;
}

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} and try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

export default {
  async fetch(request: Request, platformEnv: unknown, ctx: unknown) {
    // robots.txt follows SITE_LAUNCHED: Disallow everything until launch.
    if (new URL(request.url).pathname === "/robots.txt")
      return withSiteHeaders(
        new Response(robotsTxt(env()), {
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "public, max-age=300",
          },
        }),
      );
    try {
      const handler = await getServerEntry();
      const response = await handler.fetch(request, platformEnv, ctx);
      const page = await normalizeCatastrophicSsrResponse(response);
      const missing =
        page.status === 200 &&
        (page.headers.get("content-type") ?? "").includes("text/html") &&
        !isSitePath(new URL(request.url).pathname);
      return withSiteHeaders(
        missing ? new Response(page.body, { status: 404, headers: page.headers }) : page,
      );
    } catch (error) {
      console.error(error);
      return withSiteHeaders(
        new Response(renderErrorPage(), {
          status: 500,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      );
    }
  },
};
