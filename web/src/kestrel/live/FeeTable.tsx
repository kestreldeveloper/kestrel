import { type Fees, feeRows, feesAddUp, usd } from "../../lib/money";

export function FeeTable({ fees, caption }: { fees: Fees; caption?: string }) {
  const rows = feeRows(fees);
  const adds = feesAddUp(fees);
  return (
    <div>
      <table className="fees">
        {caption && <caption>{caption}</caption>}
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className={r.total ? "total" : undefined}>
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
