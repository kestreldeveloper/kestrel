import { useCallback, useEffect, useRef, useState } from 'react';

export type Loadable<T> =
  | { state: 'loading'; data?: undefined; error?: undefined }
  | { state: 'ready'; data: T; error?: undefined }
  | { state: 'error'; data?: undefined; error: Error };

/** Loads once and on reload(); optional polling. Keeps the last data while a poll is in flight. */
export function useApi<T>(fn: () => Promise<T>, deps: unknown[], pollMs?: number) {
  const [v, setV] = useState<Loadable<T>>({ state: 'loading' });
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const run = useCallback(async () => {
    try {
      const data = await fnRef.current();
      setV({ state: 'ready', data });
    } catch (e) {
      setV({ state: 'error', error: e as Error });
    }
    // biome-ignore lint/correctness/useExhaustiveDependencies: deps are the caller's
  }, deps);
  useEffect(() => {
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
