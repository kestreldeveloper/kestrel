import { config } from './config';
import { MAX_REQUEST_BODY_BYTES } from './lib/limits';

/**
 * Bun.serve options for the API process (audit LIM-04). It listens on LISTEN_HOST (127.0.0.1 by default: Caddy on the same
 * host is the only client, as kestrel-api.service says), never on every interface, and Bun refuses a body larger than
 * MAX_REQUEST_BODY_BYTES even when Caddy is bypassed.
 */
export function serveOptions(fetch: (req: Request) => Response | Promise<Response>) {
  return {
    hostname: config.LISTEN_HOST,
    port: config.PORT,
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    fetch,
  };
}
