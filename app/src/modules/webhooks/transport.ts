import { type RequestOptions, request } from 'node:https';
import { isIP } from 'node:net';
import { config } from '../../config';
import { BlockedDestination, checkUrlShape, hostOf, isPublicAddress, type ResolvedAddress } from './ssrf';

// The production HTTP transport for webhook deliveries. It refuses anything but https to a public address, connects
// to the address the caller already checked (no second DNS lookup), sends one POST, never follows a redirect (a 3xx is
// just a failed attempt), reads at most RESPONSE_CAP bytes of the answer and throws them away, and gives up after
// transportSettings.timeoutMs() in total (WEBHOOK_DELIVERY_TIMEOUT_MS, 5 s by default).

export const transportSettings = { timeoutMs: () => config.WEBHOOK_DELIVERY_TIMEOUT_MS };
export const RESPONSE_CAP = 4096;

export type DeliveryRequest = {
  url: string;
  /** The checked address to connect to. */
  address: ResolvedAddress;
  headers: Record<string, string>;
  body: string;
};
export type DeliveryResult = { status: number };
export type Transport = (req: DeliveryRequest) => Promise<DeliveryResult>;

function pinnedLookup(a: ResolvedAddress): RequestOptions['lookup'] {
  const fn = (_host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
    if (opts?.all) cb(null, [{ address: a.address, family: a.family }]);
    else cb(null, a.address, a.family);
  };
  return fn as unknown as RequestOptions['lookup'];
}

export const httpsTransport: Transport = async (req) => {
  const u = checkUrlShape(req.url);
  if (!isPublicAddress(req.address.address)) throw new BlockedDestination('private_address');
  const host = hostOf(u);
  return new Promise<DeliveryResult>((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, status?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve({ status: status as number });
    };
    const r = request(
      {
        method: 'POST',
        hostname: host,
        port: 443,
        path: `${u.pathname}${u.search}`,
        // pinned: the socket goes to the checked address; the certificate is still checked against the host name
        lookup: pinnedLookup(req.address),
        ...(isIP(host) ? {} : { servername: host }),
        agent: false,
        headers: { ...req.headers, 'content-length': String(Buffer.byteLength(req.body)) },
      },
      (res) => {
        let read = 0;
        res.on('data', (chunk: Buffer) => {
          read += chunk.length;
          if (read >= RESPONSE_CAP) {
            finish(null, res.statusCode ?? 0);
            res.destroy();
          }
        });
        res.on('end', () => finish(null, res.statusCode ?? 0));
        res.on('error', (e) => finish(e));
      },
    );
    const timer = setTimeout(() => {
      finish(new Error('timeout'));
      r.destroy();
    }, transportSettings.timeoutMs());
    r.on('error', (e) => finish(e));
    r.end(req.body);
  });
};
