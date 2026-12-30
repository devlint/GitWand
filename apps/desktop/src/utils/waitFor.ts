/**
 * Polls `get` until it returns a value (not null/undefined), once per animation
 * frame (16 ms timer where there is none). Resolves null after `timeoutMs`.
 * Nothing is left scheduled once it has resolved.
 */
export function waitFor<T>(get: () => T | undefined | null, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    const hasRaf = typeof requestAnimationFrame === "function";
    const start = Date.now();
    let handle: number | ReturnType<typeof setTimeout> | undefined;

    const tick = () => {
      handle = undefined;
      const v = get();
      if (v !== undefined && v !== null) return resolve(v);
      if (Date.now() - start >= timeoutMs) return resolve(null);
      handle = hasRaf ? requestAnimationFrame(tick) : setTimeout(tick, 16);
    };
    tick();
  });
}
