import { useBlockNumber } from "wagmi";
import { CHAIN_ID, config } from "../../config";
import { api } from "../../lib/api";
import { useApi } from "../../lib/useApi";

type Row = { name: string; state: "ok" | "down" | "checking"; detail: string };

function timed<T>(fn: () => Promise<T>) {
  return async () => {
    const t = performance.now();
    const v = await fn();
    return { v, ms: Math.round(performance.now() - t) };
  };
}

export function Status() {
  // a failed check is a failed check here, even while the last good answer is still known
  const health = useApi(timed(api.health), [], 30_000);
  const catalog = useApi(timed(api.catalog), [], 60_000);
  const block = useBlockNumber({ chainId: CHAIN_ID, query: { refetchInterval: 15_000 } });

  const rows: Row[] = [
    health.state === "loading"
      ? { name: "Kestrel API", state: "checking", detail: "Checking" }
      : health.error
        ? { name: "Kestrel API", state: "down", detail: health.error.message }
        : health.data.v.ok
          ? {
              name: "Kestrel API",
              state: "ok",
              detail: `Healthy in ${health.data.ms} ms${health.data.v.version ? ` · version ${health.data.v.version}` : ""}${
                health.data.v.chainId ? ` · chain ${health.data.v.chainId}` : ""
              }`,
            }
          : { name: "Kestrel API", state: "down", detail: "The API reports it is not healthy" },
    catalog.state === "loading"
      ? { name: "Card catalogue", state: "checking", detail: "Checking" }
      : catalog.error
        ? { name: "Card catalogue", state: "down", detail: catalog.error.message }
        : {
            name: "Card catalogue",
            state: "ok",
            detail: `${catalog.data.v.products.length} card${catalog.data.v.products.length === 1 ? "" : "s"} on offer · ${catalog.data.ms} ms`,
          },
    block.isPending
      ? { name: "Robinhood Chain RPC", state: "checking", detail: "Checking" }
      : block.isError
        ? { name: "Robinhood Chain RPC", state: "down", detail: "The public RPC did not answer" }
        : {
            name: "Robinhood Chain RPC",
            state: "ok",
            detail: `Latest block ${block.data?.toLocaleString("en-US")}`,
          },
  ];
  const wrongChain =
    health.state === "ready" && health.data.v.chainId && health.data.v.chainId !== CHAIN_ID;
  const allOk = rows.every((r) => r.state === "ok");
  const anyDown = rows.some((r) => r.state === "down");

  return (
    <div className="page narrow">
      <h1>Status</h1>
      <p className={`status-summary ${anyDown ? "down" : allOk ? "ok" : ""}`}>
        {anyDown
          ? "Something is not answering. Checkouts may be paused; nothing is charged while they are."
          : allOk
            ? "All checks are passing."
            : "Checking…"}
      </p>
      {wrongChain && (
        <p className="status-summary down">
          The API reports chain {String(health.state === "ready" && health.data.v.chainId)}, not
          4663.
        </p>
      )}
      <table className="status">
        <tbody>
          {rows.map((r) => (
            <tr key={r.name}>
              <th scope="row">{r.name}</th>
              <td className={`state state-${r.state}`}>
                {r.state === "ok" ? "Operational" : r.state === "down" ? "Unreachable" : "Checking"}
              </td>
              <td className="muted detail">{r.detail}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="small muted">
        The API is checked every 30 seconds from your browser
        {config.apiUrl ? ` at ${config.apiUrl}` : ""}. Robinhood Chain is a young L2 run by a single
        sequencer; if it stalls, checkouts pause and nothing is charged.
      </p>
    </div>
  );
}
