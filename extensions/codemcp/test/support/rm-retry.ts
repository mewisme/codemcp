// Windows frees the folder of an ended process a moment after it, and Node's `rmSync` gives up at once whatever
// `maxRetries` says. The tests remove their temporary folders right after they end Git and other programs, so every
// recursive removal under the temporary directory is tried again here. Loaded by vitest.config.mts before each test file.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const BUSY: Record<string, true> = { EBUSY: true, EPERM: true, ENOTEMPTY: true };

if (process.platform === "win32") {
  const remove = fs.rmSync;
  const temp = resolve(tmpdir()).toLowerCase();
  const pause = new Int32Array(new SharedArrayBuffer(4));
  fs.rmSync = (path, options) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        remove(path, options);
        return;
      } catch (error) {
        const retry = options?.recursive === true && resolve(String(path)).toLowerCase().startsWith(temp) && BUSY[(error as NodeJS.ErrnoException).code ?? ""] === true;
        // About ten seconds in all.
        if (!retry || attempt > 20) throw error;
        Atomics.wait(pause, 0, 0, attempt * 50);
      }
    }
  };
  syncBuiltinESMExports();
}
