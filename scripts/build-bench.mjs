// Repeatable Rust build benchmark. Raw results are JSON; `report` turns two result files into a table.
//   node scripts/build-bench.mjs run --label <name> [--cases a,b] [--reps 3] [--out <dir>]
//   node scripts/build-bench.mjs report <before.json> <after.json>
// CARGO_TARGET_DIR selects the measured directory, so cold runs point it at an empty one.
// Edit cases append a private function to a source file and restore the exact bytes afterwards.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { cpus, platform, release, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cargoUsage, freeBytes } from "./lib/disk-usage.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GiB = 2 ** 30;
/** Stops a run before the volume is filled. */
const RESERVE_BYTES = 12 * GiB;

const dev = ["build", "--locked", "-p", "codemcp-gateway", "-p", "codemcp-native-workspace"];
const compileTests = ["test", "--locked", "-p", "codemcp-gateway", "--no-run"];

/** The `cargo test` arguments that run only the tests of `<name>.rs`, grouped into a suite or not. */
export function focusedArgs(testsDir, name) {
  const base = ["test", "--locked", "-p", "codemcp-gateway", "--test"];
  if (existsSync(join(testsDir, `${name}.rs`))) return [...base, name];
  for (const suite of readdirSync(testsDir, { withFileTypes: true })) {
    if (suite.isDirectory() && existsSync(join(testsDir, suite.name, "main.rs")) && existsSync(join(testsDir, suite.name, `${name}.rs`))) return [...base, suite.name, `${name}::`];
  }
  throw new Error(`no gateway integration test file ${name}.rs`);
}

/** Path of the gateway integration test file `<name>.rs`, grouped into a suite or not. */
export function testFile(testsDir, name) {
  const args = focusedArgs(testsDir, name);
  const target = args[args.indexOf("--test") + 1];
  return target === name ? join(testsDir, `${name}.rs`) : join(testsDir, target, `${name}.rs`);
}

const gatewayTests = join(root, "crates/gateway/tests");
const CASES = {
  "dev-noop": { args: () => dev },
  "dev-lib-edit": { args: () => dev, edit: () => join(root, "crates/gateway/src/lib.rs") },
  "tests-noop": { args: () => compileTests },
  "tests-lib-edit": { args: () => compileTests, edit: () => join(root, "crates/gateway/src/lib.rs") },
  "tests-test-edit": { args: () => compileTests, edit: () => testFile(gatewayTests, "info") },
  "focused-test": { args: () => focusedArgs(gatewayTests, "info") },
  "focused-edit": { args: () => focusedArgs(gatewayTests, "info"), edit: () => testFile(gatewayTests, "info") },
  "gateway-test": { args: () => ["test", "--locked", "-p", "codemcp-gateway", "--no-fail-fast"] },
  "workspace-compile": { args: () => ["test", "--locked", "--workspace", "--no-run"] },
  "workspace-test": { args: () => ["test", "--locked", "--workspace", "--no-fail-fast"] },
  check: { args: () => ["check", "--locked", "--workspace", "--all-targets"] },
};

function cargo(args) {
  return new Promise((done, fail) => {
    const json = ["--message-format=json-render-diagnostics"];
    const split = args.indexOf("--");
    const full = split < 0 ? [...args, ...json] : [...args.slice(0, split), ...json, ...args.slice(split)];
    const started = process.hrtime.bigint();
    let compiledAt = started;
    const run = { fresh: 0, rebuilt: 0, linked: 0, testBinaries: 0, rebuiltCrates: {}, passed: 0, failed: 0, ignored: 0 };
    const executables = [];
    const child = spawn("cargo", full, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let pending = "";
    let tail = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      for (const line of lines) {
        if (line.startsWith("{")) {
          let message;
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          if (message.reason === "build-finished") compiledAt = process.hrtime.bigint();
          if (message.reason !== "compiler-artifact") continue;
          if (message.fresh) run.fresh += 1;
          else {
            run.rebuilt += 1;
            const name = message.target.name;
            run.rebuiltCrates[name] = (run.rebuiltCrates[name] ?? 0) + 1;
            if (message.executable) run.linked += 1;
          }
          if (message.executable) {
            executables.push(message.executable);
            if (message.profile.test) run.testBinaries += 1;
          }
        } else {
          const result = /^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/.exec(line);
          if (result) {
            run.passed += Number(result[1]);
            run.failed += Number(result[2]);
            run.ignored += Number(result[3]);
          }
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      tail = (tail + chunk).slice(-4000);
    });
    child.on("error", fail);
    child.on("close", (code) => {
      const ended = process.hrtime.bigint();
      const pdbBytes = executables.reduce((sum, exe) => {
        const pdb = exe.replace(/\.exe$/, ".pdb");
        return pdb !== exe && existsSync(pdb) ? sum + statSync(pdb).size : sum;
      }, 0);
      done({ ...run, exitCode: code, wallSeconds: Number(ended - started) / 1e9, compileSeconds: Number(compiledAt - started) / 1e9, pdbBytes, errorTail: code === 0 ? undefined : tail });
    });
  });
}

/** Median and range of a non-empty list. */
export function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { median, min: sorted[0], max: sorted.at(-1) };
}

/**
 * Temporary edits of a source file. Both methods throw, leaving the file untouched, if somebody else
 * changed it since it was read or last written here.
 */
export function guardedEdit(file) {
  const original = readFileSync(file);
  let written = original;
  const replace = (next) => {
    if (!readFileSync(file).equals(written)) throw new Error(`${file} was changed during the benchmark; it is left as it is (remove any __build_bench_ function by hand)`);
    writeFileSync(file, next);
    written = next;
  };
  return {
    append: (suffix) => replace(Buffer.concat([original, Buffer.from(suffix)])),
    restore: () => {
      if (written !== original) replace(original);
    },
  };
}

/** `path`, or its closest parent that exists. */
export function existingAncestor(path) {
  let current = path;
  while (!existsSync(current) && dirname(current) !== current) current = dirname(current);
  return current;
}

async function measure(name, reps) {
  const spec = CASES[name];
  if (!spec) throw new Error(`unknown case ${name}; one of ${Object.keys(CASES).join(", ")}`);
  const args = spec.args();
  const file = spec.edit?.();
  const runs = [];
  let edit;
  // A signal skips `finally`, so the source is restored from the handler too.
  const interrupted = () => {
    try {
      edit?.restore();
    } catch (error) {
      console.error(error.message);
    }
    process.exit(130);
  };
  const signals = ["SIGINT", "SIGTERM"];
  for (const signal of signals) process.on(signal, interrupted);
  try {
    // An edit case starts from a built tree, so only the edit is measured.
    if (file) {
      await cargo(args);
      edit = guardedEdit(file);
    }
    for (let rep = 0; rep < reps; rep += 1) {
      edit?.append(`\n#[allow(dead_code)]\nfn __build_bench_${Date.now()}_${rep}() -> u32 {\n    ${rep}\n}\n`);
      const run = await cargo(args);
      runs.push(run);
      console.log(`${name} #${rep + 1}: ${run.wallSeconds.toFixed(1)}s (compile ${run.compileSeconds.toFixed(1)}s), rebuilt ${run.rebuilt}, linked ${run.linked}, exit ${run.exitCode}`);
      if (run.exitCode !== 0 && run.failed === 0) throw new Error(`${name} failed:\n${run.errorTail}`);
    }
  } finally {
    for (const signal of signals) process.off(signal, interrupted);
    edit?.restore();
  }
  return { args, edited: file?.slice(root.length + 1), wall: summarize(runs.map((r) => r.wallSeconds)), compile: summarize(runs.map((r) => r.compileSeconds)), runs };
}

const text = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: "utf8" }).trim();

function environment(targetDir) {
  const linker = process.env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER ?? "default";
  return {
    commit: text("git", ["rev-parse", "HEAD"]),
    dirty: text("git", ["status", "--porcelain"]).split("\n").filter(Boolean),
    date: new Date().toISOString(),
    os: `${platform()} ${release()}`,
    cpu: `${cpus()[0].model} x${cpus().length}`,
    memoryGiB: Math.round(totalmem() / GiB),
    cargo: text("cargo", ["--version"]),
    rustc: text("rustc", ["-vV"]).split("\n"),
    linker,
    jobs: process.env.CARGO_BUILD_JOBS ?? "default",
    flags: Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(CARGO_(PROFILE|INCREMENTAL|ENCODED_RUSTFLAGS)|RUSTFLAGS|RUSTC_WRAPPER)/.test(key))),
    cargoConfig: readFileSync(join(root, ".cargo/config.toml"), "utf8"),
    profiles: readFileSync(join(root, "Cargo.toml"), "utf8").split(/^(?=\[)/m).filter((section) => section.startsWith("[profile")).join(""),
    targetDir: targetDir.startsWith(root) ? targetDir.slice(root.length + 1) : targetDir,
  };
}

const GiBs = (bytes) => (bytes / GiB).toFixed(1);

/** Markdown before/after table of two result files' contents. */
export function report(before, after) {
  const lines = [`| Case | ${before.label} median (range) s | ${after.label} median (range) s | Change | Linked | Test PDB GiB |`, "| --- | --- | --- | --- | --- | --- |"];
  const cell = (entry) => (entry ? `${entry.wall.median.toFixed(1)} (${entry.wall.min.toFixed(1)}-${entry.wall.max.toFixed(1)})` : "n/a");
  for (const name of new Set([...Object.keys(before.cases), ...Object.keys(after.cases)])) {
    const a = before.cases[name];
    const b = after.cases[name];
    const change = a && b ? `${(((b.wall.median - a.wall.median) / a.wall.median) * 100).toFixed(0)}%` : "n/a";
    const last = (entry, key, show) => (entry ? show(entry.runs.at(-1)[key]) : "n/a");
    lines.push(`| ${name} | ${cell(a)} | ${cell(b)} | ${change} | ${last(a, "linked", String)} → ${last(b, "linked", String)} | ${last(a, "pdbBytes", GiBs)} → ${last(b, "pdbBytes", GiBs)} |`);
  }
  lines.push("", `Target directory (hard-link deduplicated): ${GiBs(before.sizeAfter.uniqueBytes)} → ${GiBs(after.sizeAfter.uniqueBytes)} GiB; files ${before.sizeAfter.files} → ${after.sizeAfter.files}.`);
  return lines.join("\n");
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (command === "report" && rest.length === 2) {
    const [before, after] = rest.map((path) => JSON.parse(readFileSync(path, "utf8")));
    console.log(report(before, after));
    return;
  }
  const option = (name, fallback) => {
    const at = rest.indexOf(`--${name}`);
    return at < 0 ? fallback : rest[at + 1];
  };
  const label = option("label");
  if (command !== "run" || !label) throw new Error("usage: build-bench.mjs run --label <name> [--cases a,b] [--reps 3] [--out <dir>] | report <before.json> <after.json>");
  const cases = option("cases", Object.keys(CASES).join(",")).split(",");
  const reps = Number(option("reps", "3"));
  const out = resolve(root, option("out", ".local/build-bench"));
  const targetDir = resolve(process.env.CARGO_TARGET_DIR ?? join(root, "target"));
  // Only Cargo may create the target directory: it writes CACHEDIR.TAG solely when it does.
  mkdirSync(out, { recursive: true });
  const free = await freeBytes(existingAncestor(targetDir));
  const result = { label, environment: environment(targetDir), peakMemory: "not measured", freeBefore: free, sizeBefore: await cargoUsage(targetDir), cases: {} };
  const file = join(out, `${label}.json`);
  let lowestFree = free;
  for (const name of cases) {
    const available = await freeBytes(existingAncestor(targetDir));
    if (available < RESERVE_BYTES) throw new Error(`only ${GiBs(available)} GiB free; stopping to keep the ${GiBs(RESERVE_BYTES)} GiB reserve`);
    result.cases[name] = await measure(name, reps);
    result.freeAfter = await freeBytes(existingAncestor(targetDir));
    lowestFree = Math.min(lowestFree, result.freeAfter);
    result.peakDiskBytes = free - lowestFree;
    result.sizeAfter = await cargoUsage(targetDir);
    writeFileSync(file, `${JSON.stringify(result, null, 1)}\n`);
  }
  console.log(`wrote ${file}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main(process.argv.slice(2));
