// Waiting for a runtime that is being downloaded. The download belongs to nobody in particular: whoever asks next needs it too, so a
// kernel start that runs out of time or a cell that is stopped ends its own wait and never the installation.
import type { AssetManager } from "../assets/manager.js";
import type { AssetHandle, EnsureOptions } from "../assets/types.js";

/** The installed asset, or undefined when `signal` aborted first: the installation then goes on, and a lease that arrives later is released. */
export function ensureUntil(assets: Pick<AssetManager, "ensure">, id: string, options: Omit<EnsureOptions, "signal">, signal: AbortSignal): Promise<AssetHandle | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    let left = false;
    const onAbort = (): void => {
      left = true;
      resolve(undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    assets.ensure(id, options).then(
      (h) => {
        signal.removeEventListener("abort", onAbort);
        if (left) void h.lease?.release().catch(() => undefined);
        else resolve(h);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e as Error);
      },
    );
  });
}
