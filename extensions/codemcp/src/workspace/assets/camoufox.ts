import type { AssetDefinition, AssetVariant } from "./types.js";

const MiB = 1024 * 1024;

/**
 * A build of a host target. The zips have no top-level directory (Windows and Linux put the program at the top; macOS holds one
 * `Camoucat.app` bundle), so `root` is empty and `executable` is the path inside the archive. The project is published as
 * "Camoucat" since 159.0-beta.45: files and program carry that name, while CodeMCP keeps calling the browser Camoufox.
 */
const build = (target: string, suffix: string, executable: string): AssetVariant => ({ target, assetName: `camoucat-{version}-${suffix}.zip`, root: "", executable });

/**
 * Camoufox (a privacy-hardened Firefox) from `mewisme/camoucat-mirror`, which copies the release assets of the publisher
 * (`daijro/camoucat`). The release marked "Latest" there (the newest one that is not a prerelease) is installed. The Asset Manager
 * only accepts addresses that match the definition, so nothing is taken from anywhere else. The archives are about 1.3 GB and
 * unpack to about 2.6 GB (fonts dominate). Only the builds the releases really publish are mapped: there is no Windows ARM64, no
 * 32-bit and no musl Linux build here, and those hosts are reported as unsupported instead of being given a different browser.
 * Layout was read from each archive's central directory (159.0-beta.48): no symbolic links, every entry a plain file or directory,
 * at most 7 levels deep on Windows/Linux and 10 on macOS, Unix-marked executables on Linux and macOS.
 */
export const CAMOUFOX: AssetDefinition = {
  id: "camoufox",
  source: { kind: "github-release", owner: "mewisme", repo: "camoucat-mirror", tagPattern: /^v(\d+\.\d+(?:\.\d+)?-beta\.\d+)$/ },
  channel: "latest",
  targets: {
    "win32-x64": [build("win-x64", "win.x86_64", "camoucat.exe")],
    "linux-x64-gnu": [build("linux-x64", "lin.x86_64", "camoucat")],
    "linux-arm64-gnu": [build("linux-arm64", "lin.arm64", "camoucat")],
    "darwin-x64": [build("darwin-x64", "mac.x86_64", "Camoucat.app/Contents/MacOS/camoucat")],
    "darwin-arm64": [build("darwin-arm64", "mac.arm64", "Camoucat.app/Contents/MacOS/camoucat")],
  },
  verification: "github-digest",
  lifecycle: "background",
  maxArchiveBytes: 2048 * MiB,
  maxExtractedBytes: 4096 * MiB,
  unpackRatio: 1.9,
  maxEntryBytes: 512 * MiB,
  maxEntries: 8192,
  maxDepth: 12,
  preserveExecutableBits: true,
  smokeTest: "camoufox",
  // The gateway runs it without a lease.
  supersededGraceMs: 24 * 60 * 60 * 1000,
  updateCheckIntervalMs: 24 * 60 * 60 * 1000,
};
