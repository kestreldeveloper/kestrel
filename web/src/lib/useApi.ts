import { useCallback, useEffect, useRef, useState } from 'react';

export type Loadable<T> =
  | { state: 'loading'; data?: undefined; error?: undefined }
  /** `error`: the last refresh failed, so `data` is the last good answer and may be out of date. */
  | { state: 'ready'; data: T; error?: Error }
  | { state: 'error'; data?: undefined; error: Error };

/** The state after an answer. A failed refresh keeps the data, so a page never loses a panel that is asking the wallet. */
export function nextLoad<T>(prev: Loadable<T>, got: { data: T } | { error: Error }): Loadable<T> {
  if ('data' in got) return { state: 'ready', data: got.data };
  return prev.state === 'ready'
    ? { state: 'ready', data: prev.data, error: got.error }
    : { state: 'error', error: got.error };
}

/** Loads once and on reload(); optional polling. Keeps the last data while a poll is in flight and when one fails. */
export function useApi<T>(fn: () => Promise<T>, deps: unknown[], pollMs?: number) {
  const [v, setV] = useState<Loadable<T>>({ state: 'loading' });
  const fnRef = useRef(fn);
  fnRef.current = fn;
  // counts the loads of the current deps: an answer for the deps before them is dropped
  const epoch = useRef(0);
  const run = useCallback(async () => {
    const at = epoch.current;
    let got: { data: T } | { error: Error };
    try {
      got = { data: await fnRef.current() };
    } catch (e) {
      got = { error: e as Error };
    }
    if (at === epoch.current) setV((prev) => nextLoad(prev, got));
    // biome-ignore lint/correctness/useExhaustiveDependencies: deps are the caller's
  }, deps);
  useEffect(() => {
    epoch.current += 1;
    setV({ state: 'loading' });
    void run();
    if (!pollMs) return;
    const t = setInterval(() => void run(), pollMs);
    return () => clearInterval(t);
  }, [run, pollMs]);
  return { ...v, reload: run } as Loadable<T> & { reload: () => Promise<void> };
}

export function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function useOnline() {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);
  return online;
}
