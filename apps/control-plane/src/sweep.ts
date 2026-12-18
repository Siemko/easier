/**
 * A background pass every `intervalMs` (the first one after at most 5 minutes) in this control-plane task, until the
 * returned function is called. A pass that fails is logged and the next one runs on time. Every task runs it, so the
 * passes it runs must be idempotent and safe to run concurrently (retention's are: claims in the database).
 */
export function startSweep(
  label: string,
  run: () => Promise<unknown>,
  intervalMs: number,
  log: (line: string) => void = console.warn,
): () => void {
  const pass = () => void run().catch((err) => log(`[${label}] the pass failed: ${String(err)}`));
  const first = setTimeout(pass, Math.min(intervalMs, 5 * 60_000));
  const timer = setInterval(pass, intervalMs);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
