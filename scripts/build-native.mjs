// Builds the Rust gateway + NAPI module for the HOST platform and stages them inside the extensions:
//   extensions/ui/bin/codemcp-gateway[.exe]
//   extensions/workspace/native/<platform>-<arch>.node
// usage: node scripts/build-native.mjs [--debug]
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const debug = process.argv.includes("--debug");
const profile = debug ? "debug" : "release";
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: root, stdio: "inherit", ...opts });

run("cargo", ["build", "--locked", ...(debug ? [] : ["--release"]), "-p", "codemcp-gateway", "-p", "codemcp-native-workspace"]);
const meta = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
const outDir = join(meta.target_directory, profile);

const exe = process.platform === "win32" ? ".exe" : "";
mkdirSync(join(root, "extensions/ui/bin"), { recursive: true });
copyFileSync(join(outDir, `codemcp-gateway${exe}`), join(root, "extensions/ui/bin", `codemcp-gateway${exe}`));

const lib = { win32: "codemcp_native_workspace.dll", linux: "libcodemcp_native_workspace.so", darwin: "libcodemcp_native_workspace.dylib" }[process.platform];
if (!lib) throw new Error(`unsupported host platform ${process.platform}`);
mkdirSync(join(root, "extensions/workspace/native"), { recursive: true });
copyFileSync(join(outDir, lib), join(root, "extensions/workspace/native", `${process.platform}-${process.arch}.node`));
console.log(`staged ${profile} artifacts for ${process.platform}-${process.arch}`);
