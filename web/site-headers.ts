// Response headers of every page and asset, and the robots rules. Read at build time by vite.config.ts (nitro route
// rules, which the Vercel output turns into CDN headers for static files too) and in tests.
//
// SITE_LAUNCHED=1 is the one launch switch: without it every response carries `X-Robots-Tag: noindex, nofollow` and
// /robots.txt disallows everything. Flip it in the Vercel project's environment and redeploy.

export const DEFAULT_API_URL = "https://api.get-kestrel.com";

/** RPC endpoints the wallet code talks to: Robinhood Chain (checkout) and the top-up source chains. */
export const RPC_HOSTS = [
  "https://rpc.mainnet.chain.robinhood.com",
  "https://mainnet.base.org",
  "https://arb1.arbitrum.io",
  "https://ethereum.reth.rs",
  "https://56.rpc.thirdweb.com",
];

/** Only when a WalletConnect project id is configured. */
export const WALLETCONNECT_CONNECT = [
  "https://*.walletconnect.org",
  "wss://*.walletconnect.org",
  "https://*.walletconnect.com",
  "wss://*.walletconnect.com",
  "https://api.web3modal.org",
  "https://pulse.walletconnect.org",
];
export const WALLETCONNECT_FRAME = [
  "https://verify.walletconnect.org",
  "https://verify.walletconnect.com",
];

export type SiteEnv = {
  SITE_LAUNCHED?: string | undefined;
  VITE_API_URL?: string | undefined;
  VITE_WC_PROJECT_ID?: string | undefined;
  VITE_FEE_SAFE?: string | undefined;
};

export const launched = (env: SiteEnv) => env.SITE_LAUNCHED === "1";

/**
 * A launched site without the fee Safe looks fine and refuses every checkout (src/config.ts, src/lib/decode.ts), so
 * that build stops here. Previews and local builds go on without it.
 */
export function checkLaunchBuild(env: SiteEnv): void {
  if (launched(env) && !/^0x[0-9a-fA-F]{40}$/.test(env.VITE_FEE_SAFE?.trim() ?? ""))
    throw new Error(
      "SITE_LAUNCHED=1 needs VITE_FEE_SAFE, the fee Safe address on Robinhood Chain (0x and 40 hex characters). " +
        "Without it the site refuses every checkout. Set it in the build environment, or unset SITE_LAUNCHED for a preview.",
    );
}

function origin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return new URL(DEFAULT_API_URL).origin;
  }
}

export function contentSecurityPolicy(env: SiteEnv): string {
  const api = origin(env.VITE_API_URL?.trim() || DEFAULT_API_URL);
  const wc = !!env.VITE_WC_PROJECT_ID?.trim();
  const connect = ["'self'", api, ...RPC_HOSTS, ...(wc ? WALLETCONNECT_CONNECT : [])];
  return [
    "default-src 'self'",
    // TanStack Start hydrates with inline bootstrap scripts; no third-party script host is allowed.
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src ${connect.join(" ")}`,
    `frame-src ${wc ? WALLETCONNECT_FRAME.join(" ") : "'none'"}`,
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "upgrade-insecure-requests",
  ].join("; ");
}

export function siteHeaders(env: SiteEnv): Record<string, string> {
  const h: Record<string, string> = {
    "Content-Security-Policy": contentSecurityPolicy(env),
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy":
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), publickey-credentials-get=(self), publickey-credentials-create=(self)",
    "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
  };
  if (!launched(env)) h["X-Robots-Tag"] = "noindex, nofollow";
  return h;
}

export function robotsTxt(env: SiteEnv): string {
  if (!launched(env)) return "User-agent: *\nDisallow: /\n";
  return "User-agent: *\nAllow: /\nDisallow: /dashboard\nDisallow: /card\n";
}
