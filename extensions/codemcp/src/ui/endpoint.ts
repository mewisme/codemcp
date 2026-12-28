import { readFileSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";

export interface EndpointInfo {
  endpoint: string;
  token: string;
  pid: number;
  version: string;
  protocolVersion: number;
}

/** Reads `endpoint.json` written by the owning gateway. Returns undefined when absent or malformed. */
export function readEndpoint(stateDir: string): EndpointInfo | undefined {
  try {
    const j = JSON.parse(readFileSync(join(stateDir, "endpoint.json"), "utf8")) as Record<string, unknown>;
    if (typeof j["endpoint"] !== "string" || typeof j["token"] !== "string" || typeof j["pid"] !== "number" ||
        typeof j["version"] !== "string" || typeof j["protocolVersion"] !== "number") return undefined;
    return { endpoint: j["endpoint"], token: j["token"], pid: j["pid"], version: j["version"], protocolVersion: j["protocolVersion"] };
  } catch {
    return undefined;
  }
}

/** Asks once and keeps the answer: every question starts a process. A failure is not kept, so the next caller asks again. */
export function cachedStateDir(resolve: () => Promise<string>): () => Promise<string> {
  let dir: Promise<string> | undefined;
  return () => {
    dir ??= resolve().catch((e: unknown) => {
      dir = undefined;
      throw e;
    });
    return dir;
  };
}

/** Asks the gateway binary where coordination state lives, so the location is defined in exactly one place. */
export function resolveStateDir(binary: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(binary, ["--state-dir"], { env, timeout: 5000, windowsHide: true }, (err, stdout) => {
      const dir = String(stdout).trim();
      if (err || dir.length === 0) reject(new Error("cannot resolve the coordination directory"));
      else resolve(dir);
    });
  });
}
