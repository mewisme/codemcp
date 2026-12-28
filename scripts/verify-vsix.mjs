// Verifies every VSIX in dist-vsix/ before it can be called a release candidate:
//  - manifest sanity (publisher, version match, engines, license, no pnpm workspace specifiers, no scripts)
//  - no source maps, env files, keys, or plan/local documents inside
//  - only expected files, so no downloaded runtime programs or asset caches (scripts/vsix-policy.mjs)
//  - a licence notice for every npm package and crate the bundles and binaries are made from (scripts/components.mjs)
//  - native binaries that load on the oldest supported Windows and Linux machines (scripts/native-binaries.mjs)
//  - no developer paths (this checkout, home directory, user name) and no credential-looking strings in ANY file,
//    including the native binaries.
// usage: node scripts/verify-vsix.mjs [dir]
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { componentProblems } from "./components.mjs";
import { nativeProblems } from "./native-binaries.mjs";
import { forbiddenRuntimeAsset, isExpectedFile, isRuntimeBinary } from "./vsix-policy.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dir = process.argv[2] ? resolve(process.argv[2]) : join(root, "dist-vsix");
const JSZip = createRequire(join(root, "package.json"))("jszip");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

const home = (process.env.USERPROFILE ?? process.env.HOME ?? "").replace(/\\/g, "/");
const user = basename(home);
const literal = [root.replace(/\\/g, "/"), root, home, home.replace(/\//g, "\\")].filter((n) => n.length > 4);
const patterns = [
  [/[A-Za-z]:[\\/]Users[\\/][A-Za-z0-9._-]+[\\/]/g, "Windows user directory"],
  [/\/home\/[a-z_][a-z0-9_-]*\//g, "Linux home directory"],
  [/\/Users\/[A-Za-z0-9._-]+\//g, "macOS user directory"],
  [/sk-(?:proj-)?(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{24,}/g, "API key"], // must contain a digit: the secret-prefix list inside the memory crate is not a key
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, "private key"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "AWS key"],
  [/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/g, "JWT"],
  [/MASTER_PLAN|AGENT_START_PROMPT|CodeMCP-VSCode-Implementation-Blueprint/g, "private plan reference"],
  // The Camoufox viewer streams Juggler screencast frames (the gateway names `Page.startScreencast`); only a browser
  // rendered inside a webview is excluded.
  [/createWebviewPanel\([^)]*chromium/gi, "webview browser renderer (an excluded backend)"],
  [/chrome-for-testing|googlechromelabs\.github\.io|@puppeteer\/browsers/gi, "browser runtime downloader (an excluded backend)"],
  [/codemcp\.agents\.codexPath|codex exec --json|fake-codex/g, "agent CLI backend (removed)"],
];
const forbidden = /(^|\/)(\.env[^/]*|.*\.map|.*\.pem|.*\.key|\.local\/.*|.*\.sqlite|.*\.log)$/i;

const files = readdirSync(dir).filter((f) => f.endsWith(".vsix")).sort();
if (files.length === 0) throw new Error(`no VSIX in ${dir}`);
let problems = 0;
// One extension, one file per target platform.
const perTarget = new Map();
for (const f of files) { const t = /-(\d+\.\d+\.\d+[^-]*)-(.+)\.vsix$/.exec(f)?.[2] ?? f; perTarget.set(t, (perTarget.get(t) ?? 0) + 1); }
for (const [t, n] of perTarget) if (n !== 1) { problems++; console.error(`FAIL ${t}: ${n} VSIX files for one target`); }
for (const f of files) if (!f.startsWith("codemcp-") || /codemcp-(ui|workspace)-/.test(f)) { problems++; console.error(`FAIL ${f}: not the single CodeMCP extension file name`); }
const fail = (f, m) => { problems++; console.error(`FAIL ${f}: ${m}`); };

for (const f of files) {
  const bytes = readFileSync(join(dir, f));
  const zip = await JSZip.loadAsync(bytes);
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
  const mfEntry = zip.file("extension/package.json");
  if (!mfEntry) { fail(f, "no extension/package.json"); continue; }
  const mf = JSON.parse(await mfEntry.async("string"));
  if (mf.version !== version) fail(f, `version ${mf.version} != root ${version}`);
  if (mf.publisher !== "mewisme") fail(f, "unexpected publisher");
  if (!mf.engines?.vscode) fail(f, "no engines.vscode");
  if (mf.name !== "codemcp") fail(f, `unexpected extension name ${mf.name}`);
  if (mf.extensionPack || mf.extensionDependencies) fail(f, "the extension must not depend on or bundle another extension");
  if (JSON.stringify(mf.extensionKind) !== JSON.stringify(["workspace", "ui"])) fail(f, "unexpected extensionKind");
  if (mf.enabledApiProposals) fail(f, "proposed APIs must not be required");
  if (mf.scripts || mf.private) fail(f, "scripts/private left in the manifest");
  if (JSON.stringify(mf.dependencies ?? {}).includes("workspace:")) fail(f, "workspace: specifier in dependencies");
  // The Marketplace refuses an icon larger than 1024x1024 at publish time; catch it here instead.
  if (typeof mf.icon === "string") {
    const iconEntry = zip.file(`extension/${mf.icon}`);
    if (!iconEntry) fail(f, `icon ${mf.icon} is not packaged`);
    else {
      const png = await iconEntry.async("nodebuffer");
      if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) fail(f, "the icon must be a PNG");
      else if (png.readUInt32BE(16) > 1024 || png.readUInt32BE(20) > 1024) fail(f, `the icon is ${png.readUInt32BE(16)}x${png.readUInt32BE(20)}; the Marketplace allows at most 1024x1024`);
    }
  }
  // The Control Center page: local assets only, and its script must not be able to inject markup, evaluate strings or reach the network.
  for (const need of ["extension/package.nls.json", "extension/package.nls.vi.json", "extension/dist/app/control-center.js", "extension/dist/app/assets/control-center.css", "extension/dist/app/approval-detail.js", "extension/dist/app/browser-viewer.js", "extension/dist/app/assets/browser-viewer.css", "extension/dist/app/sidebar.js", "extension/dist/app/assets/sidebar.css", "extension/dist/app/form-editor.js", "extension/dist/app/assets/form-editor.css", "extension/dist/eval/bun-worker.js", "extension/dist/eval/python/runner.py", "extension/media/branding/codemcp-solid-light-512.png", "extension/media/branding/codemcp-activitybar.svg", "extension/media/branding/codemcp-outline-light.svg", "extension/media/branding/codemcp-outline-dark.svg", "extension/media/branding/codemcp-high-contrast-light.svg", "extension/media/branding/codemcp-high-contrast-dark.svg", "extension/media/branding/codemcp-icons.woff"]) if (!names.includes(need)) fail(f, `missing ${need}`);
  // The Bun runtime is provisioned on demand and never shipped: no Bun or Node binary, and the worker is plain script text.
  for (const n of names) if (isRuntimeBinary(n)) fail(f, `a runtime binary is packaged: ${n}`);
  const worker = zip.file("extension/dist/eval/bun-worker.js");
  if (worker) {
    const js = await worker.async("string");
    if (js.length > 512 * 1024) fail(f, "the Bun worker script is unexpectedly large");
    if (js.slice(0, 4) === "MZ\u0090\u0000" || js.includes("\u0000")) fail(f, "the Bun worker is not plain script text");
    for (const [re, why] of [[/\bfetch\s*\(|XMLHttpRequest|new WebSocket|https?:\/\//, "network access or a remote URL"], [/\brequire\(["']vscode["']\)|from ["']vscode["']/, "an import of the extension host API"]]) if (re.test(js)) fail(f, `the Bun worker contains ${why}`);
  }
  // The React Webview bundles (Vite output): offline and inert. React itself legitimately contains innerHTML (SVG text) and namespace/doc URLs;
  // those and the documentation / schema identifiers other bundled libraries carry as inert text are the only allowed strings (authored source is scanned for dangerouslySetInnerHTML by test/webview-registry-usage.test.ts). Network, string evaluation and any other remote URL are refused, as is any remote CSS reference.
  const allowedUrl = /^https?:\/\/(www\.w3\.org\/(1999\/xlink|2000\/svg|XML\/1998\/namespace|1998\/Math\/MathML)|react\.dev\/errors\/?|tailwindcss\.com|www\.w3\.org\/1999\/xhtml|json-schema\.org\/draft|redux(-toolkit)?\.js\.org\/Errors|bit\.ly\/3cXEKWf|\[\$\{)/;
  for (const n of names.filter((x) => /^extension\/dist\/app\/.+\.js$/.test(x))) {
    const js = await zip.files[n].async("string");
    for (const [re, why] of [[/\bouterHTML\b|\binsertAdjacentHTML\b|\bdocument\.write\b/, "markup injection"], [/\beval\s*\(|new Function\s*\(/, "string evaluation"], [/\bfetch\s*\(|XMLHttpRequest|new WebSocket|importScripts|navigator\.sendBeacon/, "network access"], [/@base-ui\//, "a Base UI package"], [/nuqs\/adapters\/next/, "the Next.js nuqs adapter"]]) if (re.test(js)) fail(f, `${n} contains ${why}`);
    for (const m of js.matchAll(/https?:\/\/[^\s"'`)\\]+/g)) if (!allowedUrl.test(m[0])) fail(f, `${n} contains a remote URL (${m[0].slice(0, 40)})`);
  }
  for (const n of names.filter((x) => /^extension\/dist\/app\/.+\.css$/.test(x))) {
    const css = await zip.files[n].async("string");
    if (/url\(\s*["']?https?:|@import\s+["']?https?:/i.test(css)) fail(f, `${n} loads a remote resource`);
  }
  if (!names.some((n) => /^extension\/LICENSE/i.test(n))) fail(f, "no LICENSE");
  if (!names.includes("extension/THIRD_PARTY_NOTICES.md")) fail(f, "no THIRD_PARTY_NOTICES.md");
  for (const p of await componentProblems(zip)) fail(f, p);
  for (const n of names.filter((x) => /^extension\/(bin\/|native\/.+\.node$)/.test(x))) for (const p of nativeProblems(await zip.files[n].async("nodebuffer"), /-(win32|linux|darwin)-[^-]+\.vsix$/.exec(f)?.[1])) fail(f, `${n} ${p}`);
  // every native module ships with an integrity record that matches it (the extension refuses to load it otherwise)
  for (const n of names.filter((x) => /^extension\/native\/.+\.node$/.test(x))) {
    const rec = zip.file(`${n}.sha256`);
    if (!rec) { fail(f, `${n} has no integrity record`); continue; }
    const want = (await rec.async("string")).trim();
    const have = createHash("sha256").update(await zip.files[n].async("nodebuffer")).digest("hex");
    if (want !== have) fail(f, `${n} does not match its integrity record`);
  }
  for (const n of names) {
    if (forbidden.test(n)) fail(f, `forbidden file ${n}`);
    const runtimeAsset = forbiddenRuntimeAsset(n);
    if (runtimeAsset) fail(f, `${n} is ${runtimeAsset}`);
    else if (!isExpectedFile(n)) fail(f, `${n} is not an expected file (runtime or cache?); add it to scripts/vsix-policy.mjs if it must ship`);
    const buf = await zip.files[n].async("nodebuffer");
    const text = buf.toString("latin1");
    for (const lit of literal) if (text.includes(lit)) fail(f, `${n} contains a developer path (${lit.slice(0, 3)}…)`);
    // Licence texts name directories of their own projects (AWS-LC has ssl/test/runner/, and `runner` is the CI user).
    if (n !== "extension/THIRD_PARTY_LICENSES.txt" && user.length > 2 && new RegExp(`[\\\\/]${user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\\\/]`, "i").test(text)) fail(f, `${n} contains the build user's name in a path`);
    for (const [re, what] of patterns) {
      re.lastIndex = 0;
      const m = re.exec(text);
      let shown = 0;
      if (m) {
        fail(f, `${n} contains a ${what}`);
        // A hosted runner path is not private: show where it sits so the build can be fixed (never outside CI).
        if (process.env.CI) for (const hit of text.matchAll(new RegExp(re.source, "g"))) { if (hit.index > m.index + 200000) break; console.error(`  near @${hit.index}: ${text.slice(Math.max(0, hit.index - 40), hit.index + 260).replace(/[^\x20-\x7e]/g, "?")}`); if (++shown >= 6) break; }
      }
    }
  }
  console.log(`checked ${f}: ${names.length} files`);
}
if (problems) { console.error(`${problems} problem(s)`); process.exit(1); }
console.log(`all ${files.length} VSIX files verified`);
