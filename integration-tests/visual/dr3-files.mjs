// Leak checks on the disposable state directory.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Every file below `dir` whose bytes contain `secret` (the gateway state must hold only verification material). */
export function filesHolding(dir, secret) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const info = statSync(path);
    if (info.isDirectory()) found.push(...filesHolding(path, secret));
    else if (info.size < 8_000_000) {
      try { if (readFileSync(path).includes(secret)) found.push(path); } catch { /* locked while being written */ }
    }
  }
  return found;
}
