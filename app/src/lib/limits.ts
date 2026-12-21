/**
 * Size limits on what a client can send the API (audit LIM-04). Caddy caps a request body at 2 MB in front; these
 * hold when the process is reached without Caddy. A JSON body over `MAX_BODY_BYTES` gets the app's JSON 413 from
 * the body-limit middleware (app.ts) before any route parses it. The largest legitimate body is a batch upload
 * (256 KB, batches/routes.ts).
 */
export const MAX_BODY_BYTES = 1024 * 1024;
/**
 * Bun's own limit (`maxRequestBodySize`, src/serve.ts) sits above `MAX_BODY_BYTES`, so a body over the app limit gets
 * the JSON 413 from the middleware; Bun's limit only cuts off what the middleware cannot see in time.
 */
export const MAX_REQUEST_BODY_BYTES = 2 * MAX_BODY_BYTES;
