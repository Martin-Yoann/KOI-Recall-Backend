/** Bounded, cached SQL probe. At most one underlying query can remain pending. */
export function createReadinessCheck(
  probe: () => Promise<boolean>,
  options: { timeoutMs?: number; cacheMs?: number } = {},
): () => Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 2000;
  const cacheMs = options.cacheMs ?? 5000;
  let cached: { value: boolean; expires: number } | null = null;
  let pending: Promise<boolean> | null = null;
  let querying = false;
  return () => {
    if (cached && cached.expires > Date.now()) return Promise.resolve(cached.value);
    if (pending) return pending;
    // A timed-out SQL request may still be completing in the driver. Do not
    // accumulate more requests while that query is outstanding.
    if (querying) return Promise.resolve(false);
    querying = true;
    const work = Promise.resolve()
      .then(probe)
      .catch(() => false)
      .finally(() => {
        querying = false;
      });
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    pending = Promise.race([work, timeout])
      .then((value) => {
        cached = { value, expires: Date.now() + cacheMs };
        return value;
      })
      .finally(() => {
        clearTimeout(timer);
        pending = null;
      });
    return pending;
  };
}
