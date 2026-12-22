// The production build of the site, pointed at the local stack of fork-site.sh. Only addresses change: the chain's RPC
// becomes the local anvil and the checkout contract is the one deployed on it. Everything else is vite.config.ts.
import type { Plugin } from "vite";
import { RPC_HOSTS } from "../site-headers";
import base from "../vite.config";

const RPC = "https://rpc.mainnet.chain.robinhood.com";
const rpc = process.env["FORK_SITE_RPC"] ?? "";
const checkout = process.env["FORK_SITE_CHECKOUT"] ?? "";
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(rpc))
  throw new Error("FORK_SITE_RPC must be http://127.0.0.1:<port>");
if (!/^0x[0-9a-fA-F]{40}$/.test(checkout)) throw new Error("FORK_SITE_CHECKOUT is not an address");

// the content security policy of the built pages is made from this list
RPC_HOSTS[RPC_HOSTS.indexOf(RPC)] = rpc;

const addresses: Plugin = {
  name: "fork-site-addresses",
  enforce: "pre",
  transform(code, id) {
    if (id.endsWith("/src/config/contracts.json")) {
      const c = JSON.parse(code);
      c.kestrel.KestrelCheckout = checkout;
      return { code: JSON.stringify(c), map: null };
    }
    return code.includes(RPC) ? { code: code.replaceAll(RPC, rpc), map: null } : null;
  },
};

export default (env: Parameters<typeof base>[0]) => {
  const c = base(env);
  return { ...c, plugins: [addresses, ...(c.plugins ?? [])] };
};
