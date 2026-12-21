import type { ReactNode } from "react";
import { config } from "../../config";

export function Loading({ label = "Loading" }: { label?: string }) {
  return (
    <p className="muted" role="status">
      {label}…
    </p>
  );
}

export function ErrorBox({ error, retry }: { error: Error; retry?: () => void }) {
  return (
    <div className="notice notice-error" role="alert">
      <p>{error.message}</p>
      {retry && (
        <button type="button" className="k-button subtle" onClick={retry}>
          Try again
        </button>
      )}
    </div>
  );
}

export function Notice({
  tone = "info",
  children,
}: {
  tone?: "info" | "warn" | "error" | "ok";
  children: ReactNode;
}) {
  return <div className={`notice notice-${tone}`}>{children}</div>;
}

export function Address({ value, kind = "address" }: { value: string; kind?: "address" | "tx" }) {
  return (
    <a
      className="mono addr"
      href={`${config.explorer}/${kind}/${value}`}
      target="_blank"
      rel="noreferrer noopener"
      title="Open in the Robinhood Chain explorer"
    >
      {value}
    </a>
  );
}

export function Section({
  id,
  title,
  intro,
  children,
}: {
  id?: string;
  title: string;
  intro?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="section" id={id} aria-labelledby={id ? `${id}-h` : undefined}>
      <div className="section-head">
        <h2 id={id ? `${id}-h` : undefined}>{title}</h2>
        {intro && <div className="section-intro">{intro}</div>}
      </div>
      <div className="section-body">{children}</div>
    </section>
  );
}
