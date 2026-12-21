import { KestrelLoading } from "../components/KestrelLoading";
import { Suspense, lazy, useEffect, useState } from "react";

// The imported site is a browser-rendered app (reads location/document at render),
// so it is only loaded after hydration.
const KestrelApp = lazy(() => import("../kestrel/app.jsx"));

export function KestrelClient() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  if (!mounted) return <KestrelLoading />;

  return (
    <Suspense fallback={<KestrelLoading />}>
      <KestrelApp />
    </Suspense>
  );
}
