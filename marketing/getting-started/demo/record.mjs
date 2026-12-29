// Lets real MCP clients work on the demo project through the real extension, answers every approval on its page and records what was
// asked, shown, decided and returned. The interfaces of the film show this data. ../docs/research/capture.md says what it proves.
//   CODEMCP_FILM_VSIX=<codemcp-x.y.z-<platform>.vsix> node marketing/getting-started/demo/record.mjs
// Practice and build use a folder, an editor and a client of their own, so nothing of the practice reaches the main project.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { feature, practice } from "./feature.mjs";
import { button, center, DIALOG, frame, freePort, h, inside, oauthClient, open, press } from "./kit.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const recorded = join(here, "recorded");
const HOST = "calm-river-demo.example.com";
/** The address of the film, written over the example one. */
const SHOWN = "calm-river-demo.trycloudflare.com";
const CLAUDE = ["Claude", "https://claude.ai/api/mcp/auth_callback"];
const PRACTICE = ["Practice client", "https://practice-client.example.com/callback"];

const base = mkdtempSync(join(tmpdir(), "film-"));
const transcript = [];
const consent = {};
const terminal = {};
/** The files each part touched, as they were and as they are now. */
const files = {};
const assert = (ok, what) => { if (!ok) throw new Error(what); };

/** Nothing of this machine stays in the record. */
function clean(text) {
  const slashes = base.replaceAll("\\", "/");
  const encoded = encodeURI(slashes).replace(/^(\w):/, "$1%3A");
  return [base, slashes, encoded].flatMap((p) => [p, p[0].toLowerCase() + p.slice(1)]).reduce((t, p) => t.replaceAll(p, ""), text).replaceAll(HOST, SHOWN);
}

/** A fresh copy of the project as a Git repository, with the same line endings on every system. */
function workspace(name) {
  const folder = join(base, name);
  cpSync(join(here, "task-board"), folder, { recursive: true });
  for (const f of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!f.isFile()) continue;
    const path = join(f.parentPath, f.name);
    writeFileSync(path, readFileSync(path, "utf8").replaceAll("\r\n", "\n"));
  }
  const git = (...args) => {
    const r = spawnSync("git", ["-c", "user.name=Maya", "-c", "user.email=maya@example.com", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], { cwd: folder, encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  };
  git("init", "--quiet", "--initial-branch", "main");
  git("add", "--all");
  git("commit", "--quiet", "--message", "Start the task board");
  return { name, folder, git, read: (path) => readFileSync(join(folder, path), "utf8") };
}

/** Runs `work` in an editor of its own on a copy of the project. */
async function inEditor(name, work) {
  const place = workspace(name);
  const port = await freePort();
  const ed = await open(place.folder, HOST, port);
  try { await work({ ...place, ed, signIn: (who) => oauthClient(port, HOST, ...who) }); }
  catch (error) {
    await h.screenshot(ed, join(here, "../out/reference/failed.png")).catch(() => undefined);
    throw error;
  } finally { await h.close(ed); }
}

const pageText = (ed) => inside(ed, "ask", "S('.cc-decision-page').innerText").then((t) => clean(t).split("\n").map((l) => l.trim()).filter(Boolean));

/** Signs a client in and grants exactly `scopes`. */
async function approve({ ed }, key, asking, scopes) {
  const token = await asking;
  await (await frame(ed, "ask")).close();
  await h.sleep(800);
  consent[key] = { before: await pageText(ed) };
  for (const scope of scopes) await press(ed, "ask", `S('[data-scope=${scope}]')`, 400);
  consent[key].after = await pageText(ed);
  await press(ed, "ask", "S('[data-choice=approve]')", 60);
  const client = await token();
  await h.sleep(1500);
  return client;
}

/** One call. With `choice` its approval page must open and is answered. */
async function call({ ed, name }, client, who, id, tool, args, choice) {
  const reply = client.call(tool, args);
  let approval;
  if (choice) {
    await (await frame(ed, "ask")).close();
    await h.sleep(900);
    approval = { title: await inside(ed, "ask", "words(S('h1'))"), choice: { deny: "Deny", allowOnce: "Allow once" }[choice], text: await pageText(ed) };
    await press(ed, "ask", `S('[data-choice=${choice}]')`, 300);
  }
  const r = await reply;
  const result = clean(r.result?.content?.map((c) => c.text).join("\n") ?? JSON.stringify(r.error));
  const isError = r.result?.isError === true || r.error !== undefined;
  transcript.push({ id, client: who, workspace: name, tool, args, ...(approval ? { approval } : {}), result, isError });
  process.stdout.write(`${id}: ${result.split("\n")[0]}\n`);
  assert(isError === (choice === "deny"), `${id} did not end as expected`);
  await h.sleep(1500);
  return result;
}

/** What the terminal printed: the command, its recorded output and CodeMCP's last line. The lines still on screen prove it. */
async function terminalText(ed, command, output) {
  const rows = await h.evaluate(ed, "[...document.querySelectorAll('.terminal-wrapper.active .xterm-rows > div')].map((e) => e.textContent.replaceAll('\\u00a0', ' ').trimEnd())");
  const seen = rows.slice(0, rows.findLastIndex((l) => l !== "") + 1);
  const lines = [`$ ${command}`, ...output.replace("\n[exit code 0]", "").split("\n"), "", seen.at(-1)];
  assert(JSON.stringify(lines.slice(-seen.length)) === JSON.stringify(seen), `the terminal shows something else: ${JSON.stringify(seen)}`);
  return lines;
}

try {
  await inEditor("task-board-practice", async (place) => {
    const client = await approve(place, "practice", place.signIn(PRACTICE)("read"), ["control"]);
    const ask = (...args) => call(place, client, "Practice client", ...args);
    const before = place.read("src/filter.js");
    await ask("practice.read", "read_file", practice.read);
    await ask("practice.denied", "edit_file", practice.denied, "deny");
    assert(place.read("src/filter.js") === before, "a denied edit changed the file");
    await ask("practice.revised", "edit_file", practice.revised, "allowOnce");
    files.practice = { "src/filter.js": { before, after: place.read("src/filter.js") } };
    const output = await ask("practice.run", "run_command", practice.command, "allowOnce");
    assert(output.includes("pass 2"), "the tests of the practice copy failed");
    terminal.practice = await terminalText(place.ed, practice.command.command, output);
    await ask("practice.network", "ast_grammar_install", practice.network, "allowOnce");
    await ask("practice.control", "debug_breakpoint_add", practice.control, "allowOnce");
  });

  await inEditor("task-board", async (place) => {
    const original = Object.fromEntries(["src/filter.js", "src/board.js", "README.md"].map((path) => [path, place.read(path)]));
    const signIn = place.signIn(CLAUDE);
    const reader = await approve(place, "claudeRead", signIn("read"), []);
    await call(place, reader, "Claude", "claude.workspace", "workspace_info", {});
    await call(place, reader, "Claude", "claude.readme", "read_file", { path: "README.md" });

    // A new sign-in does not replace the earlier grant, so that one is revoked first.
    await center(place.ed, "authentication", "clients");
    await press(place.ed, "page", button("Revoke"), 1200);
    await press(place.ed, "page", button("Revoke client", DIALOG), 2500);
    assert((await reader.call("workspace_info", {})).error !== undefined, "a revoked client could still read");

    const client = await approve(place, "claudeBuild", signIn("read"), ["write", "execute"]);
    const ask = (...args) => call(place, client, "Claude", ...args);
    await ask("build.readBoard", "read_file", feature.read);
    await ask("build.readFilter", "read_file", feature.readFilter);
    await ask("build.filter", "edit_file", feature.filter, "allowOnce");
    await ask("build.board", "edit_file", feature.board, "allowOnce");
    await ask("build.tests", "write_file", feature.tests, "allowOnce");
    const output = await ask("build.run", "run_command", feature.command, "allowOnce");
    assert(output.includes("pass 4"), "the tests of the feature failed");
    terminal.build = await terminalText(place.ed, feature.command.command, output);
    files.build = Object.fromEntries(["src/filter.js", "src/board.js", "test/my-tasks.test.js"].map((path) => [path, { before: path in original ? original[path] : "", after: place.read(path) }]));
  });

  mkdirSync(recorded, { recursive: true });
  const save = (name, value) => writeFileSync(join(recorded, name), `${JSON.stringify(value, null, 2)}\n`);
  save("transcript.json", transcript);
  save("consent.json", consent);
  save("terminal.json", terminal);
  save("files.json", files);
  process.stdout.write("recorded\n");
} catch (error) {
  process.stdout.write(`FAILED: ${error.stack}\n`);
  process.exitCode = 1;
} finally {
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
process.exit();
