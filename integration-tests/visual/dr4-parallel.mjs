// Runs DR4 capture workers side by side, one isolated VS Code window each, on non-overlapping scopes. --verify first opens two
// windows at once and proves they share nothing (user data, state directory, workspace, gateway process and port, debug port).
//
// usage: node integration-tests/visual/dr4-parallel.mjs --out <dir> [--verify] [--verify-only] [--only <worker name regex>]
//        [dr4.mjs options except --out/--only, applied to every worker: --locales --themes --passes --widths --at --version]
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { close, launch, openActivity, root, runCommand, sleep, vscodeExePath, waitFor } from "./harness.mjs";

/** name -> dr4 arguments. Scopes do not overlap; each worker keeps its own window and output directory. */
const WORKERS = {
  overview: ["--only", "^(overview|whatsNew|about)/", "--passes", "shots,checks,overlays"],
  connections: ["--only", "^connections/", "--passes", "shots,checks,overlays"],
  bearer: ["--only", "^authentication/", "--passes", "shots,checks,overlays"],
  settings: ["--only", "^settings/", "--passes", "shots,checks"],
  rows: ["--only", "^(operations|permissions|plans|diagnostics|runtimes|tools\\.[a-z]+)/", "--passes", "shots,checks"],
  integrations: ["--only", "^(subagent|browser|telegram)/", "--passes", "shots,checks"],
  chrome: ["--only", "^(sidebar|activity-panel|status-bar)/", "--passes", "sidebar,overlays,statusbar"],
};

const arg = (flag, dflt) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : dflt; };
const OUT = arg("--out");
if (!OUT) throw new Error("--out is required");
const passed = ["--locales", "--themes", "--passes", "--widths", "--at", "--version"].flatMap((f) => (arg(f) ? [f, arg(f)] : []));

async function verifyIsolation() {
  const windows = [];
  const open = async () => {
    const ed = await launch({ vscodeExe: vscodeExePath(arg("--version", "1.151.1")), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1400, height: 900 });
    windows.push(ed);
    await sleep(5000);
    await openActivity(ed, "CodeMCP");
    await runCommand(ed, "CodeMCP: Activate Here");
  };
  try {
    // Both are waited for, also when one fails: a window that opens late is closed too.
    for (const r of await Promise.allSettled([open(), open()])) if (r.status === "rejected") throw r.reason;
    const facts = [];
    for (const ed of windows) {
      const endpoint = await (async () => {
        for (let i = 0; i < 60; i++) {
          try { return JSON.parse(readFileSync(join(ed.work, "state", "mcp-endpoint.json"), "utf8")); } catch { await sleep(500); }
        }
        throw new Error(`no gateway in ${ed.work}`);
      })();
      const title = await waitFor(ed, "document.title", 10000, "the window title");
      facts.push({ work: ed.work, folder: ed.folder, debugPort: ed.port, gatewayPid: endpoint.pid, gatewayUrl: endpoint.url, title });
    }
    const shared = ["work", "folder", "debugPort", "gatewayPid", "gatewayUrl"].filter((k) => facts[0][k] === facts[1][k]);
    console.log(JSON.stringify(facts, null, 1));
    if (shared.length) throw new Error(`windows share ${shared.join(", ")}`);
    console.log("isolation verified");
  } finally {
    await Promise.all(windows.map(close));
  }
}

if (process.argv.includes("--verify") || process.argv.includes("--verify-only")) await verifyIsolation();
if (!process.argv.includes("--verify-only")) {
  const only = arg("--only") ? new RegExp(arg("--only")) : undefined;
  const chosen = Object.entries(WORKERS).filter(([name]) => !only || only.test(name));
  if (chosen.length === 0) throw new Error(`no worker matches --only ${arg("--only")}`);
  const results = await Promise.all(chosen.map(([name, args]) => new Promise((done) => {
    const dir = join(OUT, name);
    mkdirSync(dir, { recursive: true });
    const log = createWriteStream(join(dir, "run.log"));
    // dr4.mjs reads the first occurrence of an option: the shared ones go first so a caller can narrow --passes.
    const p = spawn(process.execPath, [join(root, "integration-tests/visual/dr4.mjs"), "--out", dir, ...passed, ...args], { cwd: root });
    p.stdout.pipe(log, { end: false });
    p.stderr.pipe(log, { end: false });
    p.on("exit", (code) => { log.end(); done({ name, code, dir }); });
  })));
  for (const r of results) console.log(r.name, r.code === 0 ? "finished" : `exit ${r.code}`, join(r.dir, "index.md"));
  process.exitCode = results.every((r) => r.code === 0) ? 0 : 1;
}
