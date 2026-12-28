// Builds the Rust gateway + NAPI module for the HOST platform and stages them inside the extension:
//   extensions/codemcp/bin/codemcp-gateway[.exe]
//   extensions/codemcp/native/<platform>-<arch>.node
//   extensions/codemcp/native/<platform>-<arch>.node.sha256   (integrity record checked before the module is loaded)
// A release build must load on every supported machine (scripts/native-binaries.mjs): on Windows the C runtime is linked in, and
// with --container a Linux build runs in an image with an old enough glibc. Without --container a Linux build only suits machines
// at least as new as this one, which verify-vsix.mjs refuses to ship.
// usage: node scripts/build-native.mjs [--debug] [--container]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeProblems } from "./native-binaries.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const debug = process.argv.includes("--debug");
const container = process.argv.includes("--container") && process.platform === "linux";
const profile = debug ? "debug" : "release";
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: root, stdio: "inherit", ...opts });

// Rust paths are sanitized by `trim-paths` in the release profile.
const userHome = process.env.USERPROFILE ?? process.env.HOME ?? "";
// C and C++ code (for example aws-lc, wasmtime) records __FILE__ too: MSVC trims prefixes with /d1trimfile, gcc and clang remap them.
const cflags = [root, userHome].filter((p) => p.length > 3).flatMap((p) => (process.platform === "win32" ? [`/d1trimfile:${p}`] : [`-ffile-prefix-map=${p}=/build`]));
const env = debug ? process.env : { ...process.env, CFLAGS: [process.env.CFLAGS ?? "", ...cflags].join(" ").trim(), CXXFLAGS: [process.env.CXXFLAGS ?? "", ...cflags].join(" ").trim() };
const meta = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
const outDir = join(meta.target_directory, profile);
// The Visual C++ runtime is a separate download, so the shipped binaries carry it. Development builds keep the default: the
// machine that compiled them has the runtime.
const staticCrt = !debug && process.platform === "win32" ? ["x86_64", "aarch64"].flatMap((a) => ["--config", `target.${a}-pc-windows-msvc.rustflags=["-Ctarget-feature=+crt-static"]`]) : [];
const cargo = ["build", "--locked", ...(debug ? [] : ["--release"]), ...staticCrt, "-p", "codemcp-gateway", "-p", "codemcp-native-workspace"];

// PyPA's manylinux2014: glibc 2.17 with GCC 10. Pinned by digest; after changing it, change the cache key of the release build in
// .github/workflows too, or objects compiled in the old image are linked into the new build.
const LINUX_IMAGES = {
  x64: "quay.io/pypa/manylinux2014_x86_64@sha256:f81113e126974508e12937930bb5a5bcee46584068c63bad39b0c2f55b9ed302", // 2026.12.26-1
  arm64: "quay.io/pypa/manylinux2014_aarch64@sha256:e4d7d26b1d37a6b0d7a81375578c40f30caeed714f4c4e4ef0d2bce2468dc8db", // 2026.12.26-1
};
/** Runs cargo in the image with this machine's toolchain, registry, sources and target directory at their own paths. */
function runInContainer(args) {
  const image = LINUX_IMAGES[process.arch];
  if (!image) throw new Error(`no build image is chosen for linux-${process.arch}`);
  const sysroot = realpathSync(execFileSync("rustc", ["--print", "sysroot"], { cwd: root, encoding: "utf8" }).trim());
  // Docker would create a missing directory itself, as root.
  const directory = (p) => { mkdirSync(p, { recursive: true }); return realpathSync(p); };
  const cargoHome = directory(process.env.CARGO_HOME ?? join(userHome, ".cargo"));
  directory(meta.target_directory);
  const mounts = [root, meta.target_directory, cargoHome, `${sysroot}:${sysroot}:ro`].flatMap((m) => ["-v", m.includes(":") ? m : `${m}:${m}`]);
  // By name, so that no value is written to the command line.
  const names = Object.keys(env).filter((k) => /^(CARGO_|CODEMCP_)/.test(k) && k !== "CARGO_HOME" || k === "CFLAGS" || k === "CXXFLAGS");
  run("docker", ["run", "--rm", "--user", `${process.getuid()}:${process.getgid()}`, ...mounts, ...names.flatMap((k) => ["-e", k]), "-e", "HOME=/tmp", "-e", `CARGO_HOME=${cargoHome}`, "-w", root, image, "bash", "-c", 'PATH="$0/bin:$PATH" exec cargo "$@"', sysroot, ...args], { env });
}
if (container) runInContainer(cargo);
else run("cargo", cargo, { env });

const exe = process.platform === "win32" ? ".exe" : "";
mkdirSync(join(root, "extensions/codemcp/bin"), { recursive: true });
copyFileSync(join(outDir, `codemcp-gateway${exe}`), join(root, "extensions/codemcp/bin", `codemcp-gateway${exe}`));

const lib = { win32: "codemcp_native_workspace.dll", linux: "libcodemcp_native_workspace.so", darwin: "libcodemcp_native_workspace.dylib" }[process.platform];
if (!lib) throw new Error(`unsupported host platform ${process.platform}`);
mkdirSync(join(root, "extensions/codemcp/native"), { recursive: true });
const nodeFile = join(root, "extensions/codemcp/native", `${process.platform}-${process.arch}.node`);
copyFileSync(join(outDir, lib), nodeFile);
writeFileSync(`${nodeFile}.sha256`, `${createHash("sha256").update(readFileSync(nodeFile)).digest("hex")}\n`);
if (!debug && (container || process.platform !== "linux")) {
  const problems = [join(root, "extensions/codemcp/bin", `codemcp-gateway${exe}`), nodeFile].flatMap((f) => nativeProblems(readFileSync(f), process.platform).map((p) => `${f} ${p}`));
  if (problems.length) throw new Error(problems.join("\n"));
}
console.log(`staged ${profile} artifacts for ${process.platform}-${process.arch}`);
