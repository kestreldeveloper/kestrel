import { Address } from "./ui";
import { config, isConfiguredAddress } from "../../config";
import contracts from "../../config/contracts.json";

const KESTREL_NOTES: Record<string, string> = {
  KestrelCheckout:
    "Wallet checkout: Permit2 witness = order hash; fee, Relay deposit and receipt in one transaction.",
  ReceiptAnchor: "For an hourly Merkle root of all checkout receipts.",
};
const EXTERNAL_NOTES: Record<string, string> = {
  USDG: "Global Dollar, 6 decimals. The asset checkouts pay in.",
  RelayDepository: "Relay depository the checkout deposits into.",
  Permit2: "Uniswap Permit2, used by the wallet checkout contract.",
};

function Row({ name, value, note }: { name: string; value: string; note?: string }) {
  return (
    <tr>
      <th scope="row">{name}</th>
      <td>
        {isConfiguredAddress(value) ? (
          <Address value={value} />
        ) : (
          <span className="muted">Not deployed yet</span>
        )}
      </td>
      <td className="muted small">{note}</td>
    </tr>
  );
}

export function Contracts() {
  return (
    <div className="page">
      <h1>Contracts</h1>
      <p className="muted">
        Everything runs on Robinhood Chain (chain id {contracts.chainId}). Addresses link to the
        Robinhood Chain explorer.
      </p>
      <h2>Kestrel</h2>
      <table className="contracts">
        <tbody>
          {Object.entries(contracts.kestrel).map(([k, v]) => (
            <Row key={k} name={k} value={v} note={KESTREL_NOTES[k]} />
          ))}
          <Row
            name="Fee treasury Safe"
            value={config.feeSafe ?? ""}
            note="Safe 1.4.1 (2-of-3). Receives the Kestrel fee; it only ever receives fees."
          />
        </tbody>
      </table>
      <h2>Used by the checkout</h2>
      <table className="contracts">
        <tbody>
          {Object.entries(contracts.external).map(([k, v]) => (
            <Row key={k} name={k} value={v} note={EXTERNAL_NOTES[k]} />
          ))}
        </tbody>
      </table>
    </div>
  );
}
