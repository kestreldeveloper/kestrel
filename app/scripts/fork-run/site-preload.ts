// Loaded with `bun --preload` before the real API and worker entry points of the local site stack (web/checks/fork-site.sh).
// The app runs unchanged and calls its production hosts; this sends the calls to the three outside services to the
// stand-ins on this machine and refuses every other address off it, so nothing leaves the machine.

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const STANDINS: Record<string, string> = {
  'api.relay.link': '/relay',
  'izipay.me': '/izipay',
  'api.resend.com': '/mail',
};

const base = process.env.STANDIN_URL ?? '';
const local = (u: string) => {
  try {
    return LOOPBACK.has(new URL(u).hostname);
  } catch {
    return false;
  }
};
if (!local(base)) throw new Error('site stack: STANDIN_URL must be on this machine');
for (const u of [process.env.PUBLIC_RPC_URL ?? '', ...(process.env.RPC_URLS ?? '').split(',')])
  if (!local(u)) throw new Error('site stack: every RPC must be the local anvil copy');

const real = globalThis.fetch;
const routed = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (LOOPBACK.has(url.hostname)) return real(input, init);
  const prefix = STANDINS[url.hostname];
  if (!prefix) throw new Error(`site stack: ${url.hostname} is not reachable from the local copy`);
  const to = `${base}${prefix}${url.pathname}${url.search}`;
  return input instanceof Request ? real(new Request(to, input), init) : real(to, init);
};
globalThis.fetch = Object.assign(routed, { preconnect: real.preconnect }) as typeof fetch;
