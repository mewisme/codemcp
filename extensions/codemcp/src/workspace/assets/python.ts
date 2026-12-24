import { MAX_PYTHON, MIN_PYTHON } from "../eval/python/resolver.js";
import type { AssetDefinition, AssetVariant } from "./types.js";

const MiB = 1024 * 1024;

/** The CPython minors an Eval kernel supports, as a regular expression alternation (`9|10|...|14`). */
const MINORS = Array.from({ length: MAX_PYTHON[1] - MIN_PYTHON[1] + 1 }, (_, i) => MIN_PYTHON[1] + i).join("|");

/**
 * The `install_only_stripped` build for one triple. A release carries every supported CPython at once; the newest one inside
 * {@link MIN_PYTHON}..{@link MAX_PYTHON} is installed. Free-threaded and CPU-level (`x86_64_v2`...) builds never match.
 */
const build = (target: string, triple: string, executable: string): AssetVariant => ({
  target,
  assetName: new RegExp(`^cpython-(${MIN_PYTHON[0]}\\.(?:${MINORS})\\.\\d+)\\+\\d{8}-${triple}-install_only_stripped\\.tar\\.gz$`),
  root: "python",
  executable,
});
const unix = (target: string, triple: string): AssetVariant => build(target, triple, "bin/python{minor}");

/**
 * The CPython used only when the machine has no usable one of its own, from the `astral-sh/python-build-standalone` GitHub releases
 * (tags are build dates). Each archive is a gzipped tar with one top-level `python` directory; the Unix ones hold relative symbolic links
 * (`bin/python3`, terminfo aliases) beside the real `bin/python3.<minor>` (checked against the 20261215 release). There is no 32-bit build.
 */
export const PYTHON: AssetDefinition = {
  id: "python",
  source: { kind: "github-release", owner: "astral-sh", repo: "python-build-standalone", tagPattern: /^(\d{8})$/ },
  channel: "latest",
  targets: {
    "win32-x64": [build("windows-x64", "x86_64-pc-windows-msvc", "python.exe")],
    "win32-arm64": [build("windows-aarch64", "aarch64-pc-windows-msvc", "python.exe")],
    "linux-x64-gnu": [unix("linux-x64", "x86_64-unknown-linux-gnu")],
    "linux-x64-musl": [unix("linux-x64-musl", "x86_64-unknown-linux-musl")],
    "linux-arm64-gnu": [unix("linux-aarch64", "aarch64-unknown-linux-gnu")],
    "linux-arm64-musl": [unix("linux-aarch64-musl", "aarch64-unknown-linux-musl")],
    "darwin-x64": [unix("darwin-x64", "x86_64-apple-darwin")],
    "darwin-arm64": [unix("darwin-aarch64", "aarch64-apple-darwin")],
  },
  verification: "github-digest",
  lifecycle: "on-demand",
  maxArchiveBytes: 128 * MiB,
  maxExtractedBytes: 512 * MiB,
  maxEntryBytes: 128 * MiB,
  maxEntries: 16_384,
  maxDepth: 16,
  preserveExecutableBits: true,
  smokeTest: "python",
  updateCheckIntervalMs: 24 * 60 * 60 * 1000,
};
