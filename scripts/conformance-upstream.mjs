// Runs the official MCP client conformance suite (pinned in package.json) against codemcp-upstream through its adapter,
// crates/upstream/examples/conformance_client.rs. Exits non-zero on any failure outside EXPECTED_FAILURES, and when a
// listed check starts passing (remove it from the list then).
// usage: node scripts/conformance-upstream.mjs [--report <file.md>]
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";

const SPEC = "2026-07-28";
// Multi round-trip requests (SEP-2322, `input_required`) are not implemented: the call fails instead of retrying.
const EXPECTED_FAILURES = [
  "sep-2322-client-request-state:sep-2322-client-request-state-echoed",
  "sep-2322-client-request-state:sep-2322-client-jsonrpc-id-different",
  "sep-2322-client-request-state:sep-2322-client-no-state-omitted",
];

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: { report: { type: "string" } } });
const runner = join(root, "node_modules/@modelcontextprotocol/conformance");
const { version } = JSON.parse(readFileSync(join(runner, "package.json"), "utf8"));

function buildAdapter() {
  const build = spawnSync(
    "cargo",
    ["build", "-p", "codemcp-upstream", "--example", "conformance_client", "--message-format=json-render-diagnostics"],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024 },
  );
  if (build.status !== 0) throw new Error("cargo build of the conformance client failed");
  for (const line of build.stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    const message = JSON.parse(line);
    if (message.reason === "compiler-artifact" && message.target.name === "conformance_client" && message.executable) {
      return message.executable;
    }
  }
  throw new Error("cargo did not report the conformance client executable");
}

function runSuite(command, baseline) {
  const child = spawn(
    process.execPath,
    [
      join(runner, "dist/index.js"),
      "client",
      "--command",
      command,
      "--suite",
      "all",
      "--spec-version",
      SPEC,
      "--expected-failures",
      baseline,
    ],
    { cwd: root, stdio: ["ignore", "pipe", "inherit"] },
  );
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
    process.stdout.write(chunk);
  });
  return new Promise((done, fail) => {
    child.on("error", fail);
    child.on("close", (code) => done({ code: code ?? 1, output: stripVTControlCharacters(output) }));
  });
}

// The runner executes the command through a shell; a path relative to the root keeps spaces in the checkout path out of it.
const command = relative(root, buildAdapter());
const temp = mkdtempSync(join(tmpdir(), "codemcp-conformance-"));
let result;
try {
  const baseline = join(temp, "expected-failures.yml");
  writeFileSync(baseline, `client:\n${EXPECTED_FAILURES.map((id) => `  - ${id}`).join("\n")}\n`);
  result = await runSuite(command, baseline);
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

if (values.report) {
  const start = result.output.indexOf("=== SUITE SUMMARY ===");
  writeFileSync(
    resolve(values.report),
    [
      "# Conformance: codemcp-upstream",
      "",
      `Date ${new Date().toISOString().slice(0, 10)}, ${process.platform}. Runner \`@modelcontextprotocol/conformance\` ${version}, client suite \`all\`, spec ${SPEC}.`,
      `Result: **${result.code === 0 ? "PASS" : "FAIL"}** (exit ${result.code}).`,
      "",
      "Expected failures (multi round-trip requests are unsupported):",
      "",
      ...EXPECTED_FAILURES.map((id) => `- \`${id}\``),
      "",
      "```text",
      result.output.slice(Math.max(start, 0)).trim(),
      "```",
      "",
    ].join("\n"),
  );
}
process.exitCode = result.code;
