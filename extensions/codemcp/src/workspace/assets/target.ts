import { readFileSync } from "node:fs";
import type { AssetDefinition, AssetVariant, HostTargetKey } from "./types.js";
import { AssetError } from "./errors.js";

/** What target detection looks at; injected so tests can describe any host. */
export interface HostFacts {
  platform: NodeJS.Platform;
  arch: string;
  /** Linux only: true for glibc, false for musl (and anything else). */
  glibc?: boolean | undefined;
  /** Linux x64 only: false when /proc/cpuinfo shows no AVX2 (Bun's baseline build is needed). */
  avx2?: boolean | undefined;
}

let detected: HostFacts | undefined;

/** This host. It cannot change while the process runs, and on Linux finding out takes a full Node diagnostic report. */
export const detectHost = (): HostFacts => (detected ??= inspectHost());

function inspectHost(): HostFacts {
  const facts: HostFacts = { platform: process.platform, arch: process.arch };
  if (process.platform === "linux") {
    try {
      const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
      facts.glibc = typeof header?.glibcVersionRuntime === "string";
    } catch {
      facts.glibc = false;
    }
    if (process.arch === "x64") {
      try {
        const flags = /^flags\s*:(.*)$/m.exec(readFileSync("/proc/cpuinfo", "utf8"))?.[1];
        if (flags !== undefined) facts.avx2 = / avx2( |$)/.test(` ${flags}`);
      } catch {
        // unknown: the non-baseline build is tried first and the smoke test decides
      }
    }
  }
  return facts;
}

/** The key into `AssetDefinition.targets`, or undefined for hosts no build exists for (32-bit, BSD, ...). */
export function targetKey(h: HostFacts): HostTargetKey | undefined {
  if (h.arch !== "x64" && h.arch !== "arm64") return undefined;
  switch (h.platform) {
    case "win32":
    case "darwin":
      return `${h.platform}-${h.arch}`;
    case "linux":
      return `linux-${h.arch}-${h.glibc === true ? "gnu" : "musl"}`;
    default:
      return undefined;
  }
}

/**
 * The builds to try for this host, best first. Throws `unsupported_target` before anything is requested when the
 * definition has no build for it.
 */
export function variantsFor(def: AssetDefinition, h: HostFacts, preferred?: string): AssetVariant[] {
  const key = targetKey(h);
  const list = key === undefined ? undefined : def.targets[key];
  if (key === undefined || list === undefined || list.length === 0) {
    throw new AssetError("unsupported_target", `${def.id} has no build for this system (${h.platform} ${h.arch}${h.platform === "linux" ? (h.glibc === true ? " glibc" : " musl") : ""})`);
  }
  const ordered = [...list];
  // A CPU without AVX2 starts with the baseline build, a build that already worked here goes first.
  const first = ordered.findIndex((v) => v.target === preferred || (h.avx2 === false && v.target.endsWith("-baseline")));
  if (first > 0) ordered.unshift(...ordered.splice(first, 1));
  return ordered;
}
