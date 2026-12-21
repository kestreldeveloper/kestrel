import { config } from "../../config";
import type { DecodedBatch } from "../../lib/decode";
import { eth, formatUnitsTrim, usdg } from "../../lib/money";

const fmt = (amount: bigint, unit: "USDG" | "ETH" | { symbol: string; decimals: number }) =>
  unit === "USDG"
    ? usdg(amount)
    : unit === "ETH"
      ? eth(amount)
      : `${formatUnitsTrim(amount, unit.decimals)} ${unit.symbol}`;

export function DecodedLines({
  decoded,
  unit,
  feeTo = config.feeSafe,
}: {
  decoded: DecodedBatch;
  unit: "USDG" | "ETH" | { symbol: string; decimals: number };
  feeTo?: string;
}) {
  const label = (kind: string) =>
    kind === "approve"
      ? "Approve the Relay depository to take"
      : kind === "permit"
        ? "Permit signature: the Kestrel checkout contract may take, once"
        : kind === "deposit"
          ? "Deposit to Relay (pays the card invoice)"
          : `Kestrel fee to the fee Safe${feeTo ? ` ${feeTo.slice(0, 6)}…${feeTo.slice(-4)}` : ""}`;
  return (
    <table className="decoded">
      <caption>What your wallet will be asked to sign, decoded by this site</caption>
      <tbody>
        {decoded.lines.map((l, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed order list
          <tr key={i}>
            <th scope="row">{label(l.kind)}</th>
            <td className="num">{fmt(l.amount, unit)}</td>
          </tr>
        ))}
        <tr className="total">
          <th scope="row">Leaves your wallet</th>
          <td className="num">{fmt(decoded.totalOut, unit)}</td>
        </tr>
      </tbody>
    </table>
  );
}
