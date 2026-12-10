import type { AssetDefinition, AssetVariant } from "./types.js";

const MiB = 1024 * 1024;

const v = (target: string, assetName: string, exe: string): AssetVariant => ({ target, assetName, root: assetName.replace(/\.zip$/, ""), executable: exe });

/**
 * Bun from the official `oven-sh/bun` GitHub releases. Asset names are the ones the real release publishes
 * (checked against v1.4.5); each zip holds one top-level directory named like the asset with `bun`/`bun.exe` inside.
 * The `-baseline` builds avoid AVX2 and are the fallback (or first choice on CPUs without AVX2). Android/FreeBSD
 * builds are not mapped, and `profile` builds are never used.
 */
export const BUN: AssetDefinition = {
  id: "bun",
  source: { kind: "github-release", owner: "oven-sh", repo: "bun", tagPattern: /^bun-v(\d+\.\d+\.\d+)$/ },
  channel: "latest",
  targets: {
    "win32-x64": [v("windows-x64", "bun-windows-x64.zip", "bun.exe"), v("windows-x64-baseline", "bun-windows-x64-baseline.zip", "bun.exe")],
    "win32-arm64": [v("windows-aarch64", "bun-windows-aarch64.zip", "bun.exe")],
    "linux-x64-gnu": [v("linux-x64", "bun-linux-x64.zip", "bun"), v("linux-x64-baseline", "bun-linux-x64-baseline.zip", "bun")],
    "linux-x64-musl": [v("linux-x64-musl", "bun-linux-x64-musl.zip", "bun"), v("linux-x64-musl-baseline", "bun-linux-x64-musl-baseline.zip", "bun")],
    "linux-arm64-gnu": [v("linux-aarch64", "bun-linux-aarch64.zip", "bun")],
    "linux-arm64-musl": [v("linux-aarch64-musl", "bun-linux-aarch64-musl.zip", "bun")],
    "darwin-x64": [v("darwin-x64", "bun-darwin-x64.zip", "bun"), v("darwin-x64-baseline", "bun-darwin-x64-baseline.zip", "bun")],
    "darwin-arm64": [v("darwin-aarch64", "bun-darwin-aarch64.zip", "bun")],
  },
  verification: "github-digest",
  lifecycle: "background",
  maxArchiveBytes: 160 * MiB,
  maxExtractedBytes: 512 * MiB,
  maxEntries: 16,
  smokeTest: "bun",
  updateCheckIntervalMs: 24 * 60 * 60 * 1000,
};
