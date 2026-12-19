import { config } from '../config';

const endpoints: [string, string, string][] = [
  ['GET', '/health', 'API health, chain id and version.'],
  [
    'GET',
    '/v1/catalog',
    'Cards on offer: network, region, limits, Provider fee, Apple Pay, expiry; pay assets.',
  ],
  [
    'POST',
    '/v1/checkout/quote',
    'Price-locked quote for one card: every fee, the total and the exact calls to sign.',
  ],
  ['GET', '/v1/checkout/{id}', 'An order and its status.'],
  ['POST', '/v1/checkout/{id}/submitted', 'Record the transaction hash after the buyer signs.'],
  ['POST', '/v1/topup/quote', 'Bridge a stablecoin from another chain into USDG in the buyer’s own wallet.'],
  ['GET', '/v1/topup/{id}', 'A top-up quote.'],
];

export function Docs() {
  const base = config.apiUrl || (typeof window === 'undefined' ? '' : window.location.origin);
  return (
    <div className="page">
      <h1>API</h1>
      <p className="muted">
        The endpoints this storefront uses are below. The full public API (issue, list, status, resend,
        cancel-before-delivery, sandbox, idempotency keys, signed webhooks) is on the roadmap as K5.
      </p>
      {config.docsUrl ? (
        <p>
          <a className="btn" href={config.docsUrl} target="_blank" rel="noreferrer noopener">
            Open the API reference
          </a>
        </p>
      ) : (
        <p className="small muted">The full API reference is not published yet.</p>
      )}
      <p className="small">
        Base URL: <span className="mono addr">{base}</span>
      </p>
      <table className="endpoints">
        <thead>
          <tr>
            <th scope="col">Method</th>
            <th scope="col">Path</th>
            <th scope="col">What it does</th>
          </tr>
        </thead>
        <tbody>
          {endpoints.map(([m, p, d]) => (
            <tr key={m + p}>
              <td data-label="Method" className="mono">
                {m}
              </td>
              <td data-label="Path" className="mono addr">
                {p}
              </td>
              <td data-label="What it does">{d}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="small muted">
        Amounts are USD micros (6 decimals) as strings. Errors come back as {'{ error: { code, message } }'}.
      </p>
    </div>
  );
}
