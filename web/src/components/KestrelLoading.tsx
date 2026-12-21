export function KestrelLoading() {
  return (
    <div
      className="loading-page"
      role="status"
      aria-label="Opening Kestrel"
      style={{ display: "grid", minHeight: "100svh", placeItems: "center", background: "#0b0d0c" }}
    >
      <img width="58" height="58" src="/brand/kestrel-icon.png" alt="Kestrel" />
    </div>
  );
}
