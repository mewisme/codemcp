// The DR3 evidence directory: one webview image per surface, state, width, locale and theme, the measured problems, and an index
// (index.json and index.md) rebuilt after every step. Secrets are masked in the page before any shot (see mask()).
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ccPage, pageSession, root, screenshot, setWebviewSize, sleep, webviewRect } from "./harness.mjs";
import { settle } from "./nav.mjs";
import { CSP, GEOMETRY, TOOLBARS } from "./checks.mjs";

/** The only standard Control Center screenshot widths; other widths are measured, not shot, unless a defect needs a picture. */
export const SHOT_WIDTHS = [640, 1440];
export const HEIGHT = 820;

const slug = (s) => String(s).replace(/[^A-Za-z0-9.-]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "default";

export function createEvidence(out, title = "DR3 evidence") {
  const indexPath = join(out, "index.json");
  const index = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, "utf8")) : { build: {}, images: [], checks: [], failures: [], skipped: [] };
  index.build.head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  index.build.dist = createHash("sha256").update(readFileSync(join(root, "extensions/codemcp/dist/app/control-center.js"))).update(readFileSync(join(root, "extensions/codemcp/dist/extension.js"))).digest("hex").slice(0, 16);
  const save = () => {
    mkdirSync(out, { recursive: true });
    writeFileSync(indexPath, JSON.stringify(index, null, 1));
    writeFileSync(join(out, "index.md"), markdown(index, title));
  };
  return {
    index,
    save,
    /** A measured property. An empty `problems` is a pass. */
    check(name, problems, at = {}) {
      const list = Array.isArray(problems) ? problems : problems ? [String(problems)] : [];
      index.checks = index.checks.filter((c) => !(c.name === name && c.width === at.width && c.theme === at.theme && c.locale === at.locale && c.surface === at.surface && c.state === at.state));
      index.checks.push({ name, ...at, ok: list.length === 0, problems: list });
      if (list.length) console.log("FAIL", name, JSON.stringify(at), list.join("; ").slice(0, 300));
      return list.length === 0;
    },
    fail(what, error) { console.log("FAIL", what, String(error?.message ?? error)); index.failures.push({ what, error: String(error?.message ?? error) }); },
    /** What the window showed when a step failed (masked), for diagnosis; not part of the screenshot set. */
    async failed(ed, what, error) {
      this.fail(what, error);
      try {
        const p = await editorPage(ed);
        let text;
        try { await p.eval(MASK); text = await p.eval(`document.body.innerText`); } finally { p.close(); }
        writeFileSync(join(out, `failure-${slug(what)}.txt`), text);
      } catch { /* no page to read */ }
      await screenshot(ed, join(out, `failure-${slug(what)}.png`)).catch(() => undefined);
    },
    skip(what, reason) { console.log("SKIP", what, reason); index.skipped.push({ what, reason }); },
    /** One image of the editor webview (never also the whole window). */
    async shot(ed, meta, rect) {
      const clip = rect ?? (await webviewRect(ed));
      const name = join("screens", slug(meta.surface), `${slug(meta.state)}__w${meta.width}__${meta.locale}__${meta.theme}${meta.segment ? `__s${meta.segment}` : ""}.png`).replace(/\\/g, "/");
      await screenshot(ed, join(out, name), clip ? { x: clip.x, y: clip.y, width: clip.width, height: clip.height } : undefined);
      index.images = index.images.filter((i) => i.file !== name);
      index.images.push({ file: name, ...meta, time: new Date().toISOString() });
    },
  };
}

function markdown(index, title) {
  const lines = [`# ${title}`, "", `head ${index.build.head} · dist ${index.build.dist}`, "", "## Images", "", "| surface | state | width | locale | theme | file |", "| --- | --- | --- | --- | --- | --- |"];
  for (const i of [...index.images].sort((a, b) => a.file.localeCompare(b.file))) lines.push(`| ${i.surface} | ${i.state} | ${i.width} | ${i.locale} | ${i.theme} | [${i.file.split("/").pop()}](${i.file}) |`);
  const bad = index.checks.filter((c) => !c.ok);
  lines.push("", "## Checks", "", `${index.checks.length - bad.length} passed, ${bad.length} failed`, "");
  for (const c of bad) lines.push(`- **${c.name}** (${[c.surface, c.state, c.width, c.locale, c.theme].filter(Boolean).join(", ")}): ${c.problems.join("; ")}`);
  if (index.failures.length) lines.push("", "## Failures", "", ...index.failures.map((f) => `- ${f.what}: ${f.error}`));
  if (index.skipped.length) lines.push("", "## Skipped", "", ...index.skipped.map((f) => `- ${f.what}: ${f.reason}`));
  return `${lines.join("\n")}\n`;
}

/** Replaces anything shaped like a managed token or a fixture key with dots, in the page, before a shot. */
export const MASK = `(() => { const re = /cmcp_[0-9a-f]{16}_[0-9a-f]{64}|sk-fake-[A-Za-z0-9-]+/g; let n = 0; const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); for (let t = walk.nextNode(); t; t = walk.nextNode()) if (re.test(t.nodeValue)) { t.nodeValue = t.nodeValue.replace(re, '••••••••'); n++; } for (const f of document.querySelectorAll('input, textarea')) if (re.test(f.value)) { f.style.webkitTextSecurity = 'disc'; n++; } return n; })()`;

/** The webview's own page: `.cc` pages are the Control Center; anything else is the first editor webview that has text. */
async function editorPage(ed) {
  const p = await pageSession(ed).catch(() => undefined);
  return p ?? (await ccPage(ed));
}

/** The page's size and state after it settled, with nothing focused. */
export async function measure(ed) {
  const p = await editorPage(ed);
  try {
    await p.eval(`(() => { document.scrollingElement.scrollTop = 0; document.activeElement?.blur(); return 1; })()`);
    await settle(p);
    await p.eval(MASK);
    return await p.eval(`({ width: innerWidth, height: innerHeight, total: document.scrollingElement.scrollHeight })`);
  } finally { p.close(); }
}

/**
 * Sizes the webview so that the page itself is \`width\` wide: the room of the vertical scrollbar comes on top. The page
 * reserves it even when nothing scrolls (scrollbar-gutter), which \`clientWidth\` of the root does not tell, so the body is measured.
 * (The layout contract's widths are widths of the page, not of the viewport with its scrollbar.)
 */
export async function setPageWidth(ed, width) {
  await setWebviewSize(ed, width, HEIGHT);
  const p = await editorPage(ed);
  let bar;
  try { bar = await p.eval(`innerWidth - Math.round(document.body.getBoundingClientRect().width)`); } finally { p.close(); }
  if (bar > 0) await setWebviewSize(ed, width + bar, HEIGHT);
}

/**
 * The standard record of the shown page at `width`: the first screen (and the end of a page that is much longer), the geometry,
 * toolbar and CSP checks. `meta` = { surface, state, locale, theme }.
 */
export async function capture(ed, evidence, meta, width, { shoot = true } = {}) {
  await setPageWidth(ed, width);
  const size = await measure(ed);
  const at = { ...meta, width };
  const p = await editorPage(ed);
  try {
    evidence.check("geometry", await p.eval(GEOMETRY), at);
    evidence.check("toolbars", await p.eval(TOOLBARS), at);
    evidence.check("csp", await p.eval(CSP), at);
    if (!shoot) return size;
    await evidence.shot(ed, at);
    if (size.total - size.height > 200) {
      await p.eval(`(() => { document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight; return 1; })()`);
      await sleep(200);
      await evidence.shot(ed, { ...at, segment: 2 });
      await p.eval(`(() => { document.scrollingElement.scrollTop = 0; return 1; })()`);
    }
    return size;
  } finally { p.close(); }
}
