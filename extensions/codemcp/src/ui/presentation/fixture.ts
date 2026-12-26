// Visual QA only. A development or test build can be pointed (CODEMCP_VISUAL_FIXTURE) at a JSON file whose contents replace parts
// of the shown state, so screenshots can include states no machine reaches on demand (a verified sign-in needs a real account).
// The page and the sidebar still render through the real extension in a real editor; the screenshots are labelled as fixtures.
// A production build never reads the variable.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import type { PresentationStore } from "./store.js";

export function watchVisualFixture(path: string, force: PresentationStore["force"], stats: () => Record<string, number>, log: (line: string) => void): { dispose(): void } {
  let seen = "";
  const read = (): void => {
    try {
      const stamp = String(statSync(path).mtimeMs);
      if (stamp === seen) return;
      seen = stamp;
      const text = readFileSync(path, "utf8").trim();
      const patch = text === "" ? undefined : (JSON.parse(text) as Record<string, unknown>);
      // JSON has no `undefined`: this word stands for a fact nobody has answered yet (the loading state of a page).
      for (const [k, v] of Object.entries(patch ?? {})) if (v === "__unanswered__") patch![k] = undefined;
      force(patch as Parameters<PresentationStore["force"]>[0]);
    } catch {
      /* no fixture yet, or half-written: try again on the next tick */
    }
  };
  log("visual fixture is active (development build)");
  const h = setInterval(read, 400);
  // The counters the idle-refresh measurement reads (fetches, change notifications and sidebar redraws since start).
  const s = setInterval(() => { try { writeFileSync(`${path}.stats.json`, JSON.stringify({ at: Date.now(), ...stats() })); } catch { /* the folder is gone */ } }, 1000);
  read();
  return { dispose: () => { clearInterval(h); clearInterval(s); } };
}
