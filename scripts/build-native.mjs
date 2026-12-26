// Builds the Rust gateway + NAPI module for the HOST platform and stages them inside the extension:
//   extensions/codemcp/bin/codemcp-gateway[.exe]
//   extensions/codemcp/native/<platform>-<arch>.node
//   extensions/codemcp/native/<platform>-<arch>.node.sha256   (integrity record checked before the module is loaded)
// usage: node scripts/build-native.mjs [--debug]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const debug = process.argv.includes("--debug");
const profile = debug ? "debug" : "release";
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: root, stdio: "inherit", ...opts });

// Rust paths are sanitized by `trim-paths` in the release profile.
const userHome = process.env.USERPROFILE ?? process.env.HOME ?? "";
// C and C++ code (for example aws-lc, wasmtime) records __FILE__ too: MSVC trims prefixes with /d1trimfile, gcc and clang remap them.
const cflags = [root, userHome].filter((p) => p.length > 3).flatMap((p) => (process.platform === "win32" ? [`/d1trimfile:${p}`] : [`-ffile-prefix-map=${p}=/build`]));
const env = debug ? process.env : { ...process.env, CFLAGS: [process.env.CFLAGS ?? "", ...cflags].join(" ").trim(), CXXFLAGS: [process.env.CXXFLAGS ?? "", ...cflags].join(" ").trim() };
run("cargo", ["build", "--locked", ...(debug ? [] : ["--release"]), "-p", "codemcp-gateway", "-p", "codemcp-native-workspace"], { env });
const meta = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
const outDir = join(meta.target_directory, profile);

const exe = process.platform === "win32" ? ".exe" : "";
mkdirSync(join(root, "extensions/codemcp/bin"), { recursive: true });
copyFileSync(join(outDir, `codemcp-gateway${exe}`), join(root, "extensions/codemcp/bin", `codemcp-gateway${exe}`));

const lib = { win32: "codemcp_native_workspace.dll", linux: "libcodemcp_native_workspace.so", darwin: "libcodemcp_native_workspace.dylib" }[process.platform];
if (!lib) throw new Error(`unsupported host platform ${process.platform}`);
mkdirSync(join(root, "extensions/codemcp/native"), { recursive: true });
const nodeFile = join(root, "extensions/codemcp/native", `${process.platform}-${process.arch}.node`);
copyFileSync(join(outDir, lib), nodeFile);
writeFileSync(`${nodeFile}.sha256`, `${createHash("sha256").update(readFileSync(nodeFile)).digest("hex")}\n`);
console.log(`staged ${profile} artifacts for ${process.platform}-${process.arch}`);
