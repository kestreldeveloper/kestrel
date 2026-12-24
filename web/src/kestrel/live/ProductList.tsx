import { Link } from "./nav";
import { api, type Catalog } from "../../lib/api";
import { cardName, expiryText } from "../../lib/cardInfo";
import { describeFee, usd } from "../../lib/money";
import { useApi } from "../../lib/useApi";
import { ErrorBox, Loading } from "./ui";

export function useCatalog() {
  return useApi<Catalog>(() => api.catalog(), []);
}

export function ProductList({ catalog }: { catalog: ReturnType<typeof useCatalog> }) {
  if (catalog.state === "loading") return <Loading label="Loading the card catalogue" />;
  if (catalog.state === "error") return <ErrorBox error={catalog.error} retry={catalog.reload} />;
  const products = catalog.data.products;
  if (products.length === 0)
    return (
      <p className="muted">
        No cards are on offer right now. The catalogue follows the Provider; check back later.
      </p>
    );
  return (
    <table className="products">
      <thead>
        <tr>
          <th scope="col">Card</th>
          <th scope="col">Region</th>
          <th scope="col">Amount</th>
          <th scope="col">Provider fee</th>
          <th scope="col">Apple Pay</th>
          <th scope="col">Expiry</th>
          <th scope="col">
            <span className="sr-only">Buy</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {products.map((p) => (
          <tr key={p.id}>
            <td data-label="Card">{cardName(p.id, p.network)}</td>
            <td data-label="Region">{p.region}</td>
            <td data-label="Amount" className="num">
              {usd(p.minUsdMicros)} – {usd(p.maxUsdMicros)}
            </td>
            <td data-label="Provider fee" className="num">
              {describeFee(p.feeBps, p.feeFlatMicros)}
            </td>
            <td data-label="Apple Pay">{p.applePay ? "Yes" : "No"}</td>
            <td data-label="Expiry">{expiryText(p)}</td>
            <td className="row-action">
              <Link className="k-button" to={`/checkout?product=${encodeURIComponent(p.id)}`}>
                Buy
              </Link>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
