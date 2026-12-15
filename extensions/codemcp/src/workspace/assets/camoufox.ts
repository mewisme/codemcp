import type { AssetDefinition, AssetVariant } from "./types.js";

const MiB = 1024 * 1024;

/**
 * The Camoufox build CodeMCP is tested with. A different tag is chosen with `manager.configure("camoufox", { channel: "pinned", releaseTag })`
 * and only has to match `tagPattern`; the asset names follow the version.
 */
export const CAMOUFOX_TAG = "v152.0.4-beta.30";

/**
 * A build of a host target. Camoufox's zips have no top-level directory (Windows and Linux put the program at the top; macOS holds one
 * `Camoufox.app` bundle), so `root` is empty and `executable` is the path inside the archive.
 */
const build = (target: string, suffix: string, executable: string): AssetVariant => ({ target, assetName: `camoufox-{version}-${suffix}.zip`, root: "", executable });

/**
 * Camoufox (a privacy-hardened Firefox) from the release feed of its publisher. The project moved from `daijro/camoufox` to
 * `daijro/camoucat`; GitHub still answers the old name, but release metadata and download addresses name the new one, and the
 * Asset Manager only accepts addresses that match the definition, so this names the new one. The archives are about 0.3 to 0.66 GB
 * and unpack to about 0.7 to 1.3 GB (fonts dominate). Only the builds the release really publishes are mapped (checked against
 * v152.0.4-beta.30): there is no Windows ARM64, no 32-bit and no musl Linux build, and those hosts are reported as unsupported
 * instead of being given a different browser. Layout was read from each archive's central directory: no symbolic links, every entry a
 * plain file or directory, at most 5 levels deep on Windows/Linux and 8 on macOS, Unix-marked executables on Linux and macOS.
 */
export const CAMOUFOX: AssetDefinition = {
  id: "camoufox",
  source: { kind: "github-release", owner: "daijro", repo: "camoucat", tagPattern: /^v(\d+\.\d+\.\d+-beta\.\d+)$/ },
  channel: "pinned",
  releaseTag: CAMOUFOX_TAG,
  targets: {
    "win32-x64": [build("win-x64", "win.x86_64", "camoufox.exe")],
    "linux-x64-gnu": [build("linux-x64", "lin.x86_64", "camoufox")],
    "linux-arm64-gnu": [build("linux-arm64", "lin.arm64", "camoufox")],
    "darwin-x64": [build("darwin-x64", "mac.x86_64", "Camoufox.app/Contents/MacOS/camoufox")],
    "darwin-arm64": [build("darwin-arm64", "mac.arm64", "Camoufox.app/Contents/MacOS/camoufox")],
  },
  verification: "github-digest",
  lifecycle: "background",
  maxArchiveBytes: 1024 * MiB,
  maxExtractedBytes: 2048 * MiB,
  maxEntryBytes: 512 * MiB,
  maxEntries: 2048,
  maxDepth: 12,
  preserveExecutableBits: true,
  smokeTest: "camoufox",
  updateCheckIntervalMs: 24 * 60 * 60 * 1000,
};
