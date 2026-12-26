// Watches the definition directories of the roots and the global one. It only reports that something changed; the
// listener debounces and rescans.
import { join, relative, sep } from "node:path";
import { DEFINITION_DIRS, isConfigPath, PROJECT_LAYOUT } from "./layout.js";

export interface Disposable {
  dispose(): void;
}

export interface WatchHost {
  /** Calls `changed` with the file system path of anything created, changed or deleted matching `glob` below `base`. */
  watch(base: string, glob: string, changed: (fsPath: string) => void): Disposable;
}

const below = (base: string, path: string): string[] => relative(base, path).split(sep);

export function watchSources(host: WatchHost, roots: readonly string[], globalDir: string | undefined, changed: () => void): Disposable {
  const dirs = PROJECT_LAYOUT.map((l) => l.dir as string);
  const projectGlob = `{${[...dirs, ...dirs.map((d) => `${d}/**`)].join(",")}}`;
  const watchers = roots.map((root) =>
    host.watch(root, projectGlob, (path) => {
      const [dir, ...rest] = below(root, path);
      if (dir !== undefined && dirs.includes(dir) && isConfigPath(rest)) changed();
    }),
  );
  if (globalDir !== undefined) {
    // Not recursive: the global directory is shared with other products whose logs and state change constantly.
    const global = (path: string): void => {
      if (isConfigPath(below(globalDir, path))) changed();
    };
    watchers.push(host.watch(globalDir, "*", global));
    for (const def of DEFINITION_DIRS) watchers.push(host.watch(join(globalDir, def), "*", global));
  }
  return { dispose: () => watchers.forEach((w) => w.dispose()) };
}
