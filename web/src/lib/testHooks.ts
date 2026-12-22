// For tests only: runs one component as a function, with its state and effects but without a page. Mock react with it:
// vi.mock("react", async (real) => (await import("./testHooks")).hooks(await real()));

type Slot = { v?: unknown; d?: unknown[]; off?: unknown; current?: unknown };
type El = { type: unknown; props: Record<string, unknown> };

let slots: Slot[] = [];
let at = 0;
let dirty = false;
let effects: (() => void)[] = [];

const changed = (a: unknown[] | undefined, b: unknown[] | undefined) =>
  !a || !b || a.some((x, n) => !Object.is(x, b[n]));

export const hooks = (real: object) => {
  const useState = (init: unknown) => {
    const n = at++;
    slots[n] ??= { v: typeof init === "function" ? init() : init };
    const s = slots[n];
    const set = (x: unknown) => {
      const v = typeof x === "function" ? x(s.v) : x;
      if (Object.is(v, s.v)) return;
      s.v = v;
      dirty = true;
    };
    return [s.v, set];
  };
  const memo = (f: () => unknown, d: unknown[]) => {
    const n = at++;
    if (!slots[n] || changed(slots[n].d, d)) slots[n] = { d, v: f() };
    return slots[n].v;
  };
  const useEffect = (f: () => unknown, d?: unknown[]) => {
    const n = at++;
    const s = slots[n];
    if (s && !changed(s.d, d)) return;
    slots[n] = { d, off: s?.off };
    effects.push(() => {
      const { off } = slots[n];
      if (typeof off === "function") off();
      slots[n].off = f();
    });
  };
  const useRef = (v: unknown) => {
    const n = at++;
    slots[n] ??= { current: v };
    return slots[n];
  };
  const useCallback = (f: unknown, d: unknown[]) => memo(() => f, d);
  return { ...real, useState, useMemo: memo, useEffect, useRef, useCallback };
};

/** Takes the mounted component off the page: its effects are cleaned up. */
export function unmount() {
  for (const { off } of slots) if (typeof off === "function") off();
  slots = [];
}

/** Mounts the component afresh, with state of its own: a page and a box of it can be run side by side. `settle` renders until nothing changes; `pause` lets pending promises finish. */
export function mount<P>(
  component: (props: P) => unknown,
  props: P,
  pause: () => Promise<unknown>,
) {
  const mine: Slot[] = [];
  slots = mine;
  let tree: unknown;
  const settle = async () => {
    for (let n = 0; n < 40; n++) {
      dirty = false;
      slots = mine;
      at = 0;
      effects = [];
      tree = component(props);
      for (const e of effects) e();
      await pause();
      if (!dirty) return;
    }
    throw new Error("the component never settles");
  };
  const all = (x: unknown, out: El[] = []): El[] => {
    if (Array.isArray(x)) for (const y of x) all(y, out);
    else if (x && typeof x === "object" && "props" in x) {
      out.push(x as El);
      all((x as El).props.children, out);
    }
    return out;
  };
  const textOf = (x: unknown): string =>
    Array.isArray(x)
      ? x.map(textOf).join("")
      : typeof x === "string" || typeof x === "number"
        ? String(x)
        : x && typeof x === "object" && "props" in x
          ? textOf((x as El).props.children)
          : "";
  return {
    settle,
    unmount: () => {
      slots = mine;
      unmount();
    },
    all: () => all(tree),
    text: () => textOf(tree),
    button: (label: string) =>
      all(tree).find((e) => e.type === "button" && textOf(e).trim().startsWith(label)),
    /** Runs a handler of an element and renders what came of it. */
    act: async (e: El | undefined, handler: string, arg?: unknown) => {
      if (!e) throw new Error(`nothing to ${handler}`);
      (e.props[handler] as (x: unknown) => void)(arg);
      await settle();
    },
  };
}
