// Where capability definitions live on disk. Pure: no I/O.
import { isAbsolute, join, resolve } from "node:path";

/** The only file names CodeMCP reads or writes in a configuration directory; other files there belong to someone else. */
export const CONFIG_FILES = ["mcp.json", "capabilities.json", "capabilities.lock.json"] as const;
/** Definition directories next to the files above (skills are loaded by the skill loader). */
export const DEFINITION_DIRS = ["rules", "prompts", "agents", "tools", "workflows", "profiles", "bundles", "plugins"] as const;
/** Per-root configuration directories, lowest precedence first. */
export const PROJECT_LAYOUT = [{ scope: "project", dir: ".agents" }, { scope: "projectLocal", dir: ".cm" }] as const;

export type ConfigScope = "global" | "project" | "projectLocal";

export const MAX_DEFINITIONS_PER_DIR = 64;
export const MAX_FILE_BYTES = 256 * 1024;

export interface GlobalDir {
  /** Absolute directory, or undefined when none may be read. */
  dir: string | undefined;
  /** Display name that never reveals an absolute path. */
  label: string;
  problem?: string;
}

/** `CODEMCP_CONFIG_DIR` when set (it must be absolute), else `~/.cm`. */
export function globalConfigDir(env: NodeJS.ProcessEnv, home: string | undefined): GlobalDir {
  const override = env["CODEMCP_CONFIG_DIR"];
  if (override !== undefined && override !== "") {
    if (!isAbsolute(override)) return { dir: undefined, label: "CODEMCP_CONFIG_DIR", problem: "CODEMCP_CONFIG_DIR is not an absolute path, so global configuration is not read" };
    return { dir: resolve(override), label: "CODEMCP_CONFIG_DIR" };
  }
  return { dir: home ? join(home, ".cm") : undefined, label: "~/.cm" };
}

/** Whether a path below a configuration directory is one that discovery reads (used to filter watcher events). */
export function isConfigPath(segs: readonly string[]): boolean {
  const [first] = segs;
  if (first === undefined) return true;
  if (segs.length === 1 && (CONFIG_FILES as readonly string[]).includes(first)) return true;
  return (DEFINITION_DIRS as readonly string[]).includes(first);
}
