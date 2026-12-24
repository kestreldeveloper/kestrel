import { useNow } from "../../lib/useApi";

export function msLeft(until: string | number, now: number) {
  return Math.max(0, new Date(until).getTime() - now);
}

export function fmtClock(ms: number) {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function LockCountdown({
  until,
  asset,
  ended,
}: {
  until: string | number;
  asset: "USDG" | "ETH";
  /** What the page does once the lock has ended. Say it only where the page really does it. */
  ended?: string;
}) {
  const now = useNow(1000);
  const left = msLeft(until, now);
  return (
    <p className={`lock ${left < 120_000 ? "lock-low" : ""}`} aria-live="polite">
      {left > 0 ? (
        <>
          {asset === "ETH" ? "ETH price locked" : "Price locked"} for{" "}
          <strong className="mono">{fmtClock(left)}</strong>
        </>
      ) : (
        <>Price lock ended.{ended && ` ${ended}`}</>
      )}
    </p>
  );
}
