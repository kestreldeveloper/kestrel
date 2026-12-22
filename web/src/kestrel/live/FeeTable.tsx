import { type Fees, feeRows, feesAddUp, usd } from "../../lib/money";

type Props = {
  fees: Fees;
  caption?: string;
  /** First payment of a two-step card: the card amount is paid by the second payment. */
  cardLater?: boolean;
};

export function FeeTable({ fees, caption, cardLater = false }: Props) {
  const rows = feeRows(fees, cardLater);
  const adds = feesAddUp(fees, cardLater);
  return (
    <div>
      <table className="fees">
        {caption && <caption>{caption}</caption>}
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className={r.total ? "total" : r.later ? "muted" : undefined}>
              <th scope="row">{r.label}</th>
              <td className="num">{usd(r.micros)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!adds && (
        <p className="small warn-text">
          The lines above do not add up to the total sent by the API. Do not pay.
        </p>
      )}
      <p className="small muted">
        USDG is priced at 1 USD. Amounts come from the Provider invoice and the built payment.
      </p>
    </div>
  );
}
