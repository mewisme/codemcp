// `AbortSignal.any` exists from Node 18.17 / 20.3; the oldest supported editor runs Node 18.15, so it is used when present and
// otherwise one controller follows every input signal.

/** A signal that aborts, with the same reason, as soon as any of `signals` does. */
export function anySignal(signals: readonly AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any([...signals]);
  const ctl = new AbortController();
  for (const s of signals) {
    if (s.aborted) { ctl.abort(s.reason); return ctl.signal; }
  }
  for (const s of signals) s.addEventListener("abort", () => ctl.abort(s.reason), { once: true, signal: ctl.signal });
  return ctl.signal;
}
