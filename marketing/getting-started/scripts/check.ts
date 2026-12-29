/**
 * Rules of docs/CONTRACT.md that a machine can see, without a browser and without a rendered file:
 * the generated files are current, no picture of an interface is loaded, time comes from one clock, every sound lies in its chapter,
 * nothing looks like a secret or a private place. Too little reading time is a warning.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import timeline from "../src/timeline.json" with { type: "json" };
import type { Plan } from "../src/lib/timeline.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const files = (dir: string): string[] => (existsSync(resolve(root, dir)) ? readdirSync(resolve(root, dir), { recursive: true, withFileTypes: true }) : [])
  .filter((e) => e.isFile() && !e.parentPath.includes("node_modules"))
  .map((e) => relative(root, resolve(e.parentPath, e.name)).replaceAll("\\", "/"));

const errors: string[] = [], warnings: string[] = [];
/** Every match of `pattern` outside comments, as `file:line  text`. */
function matches(names: string[], pattern: RegExp, message: string, allow: (m: RegExpExecArray, name: string) => boolean = () => false): void {
  for (const name of names) {
    // Comments go, line numbers stay.
    let text = readFileSync(resolve(root, name), "utf8");
    if (/\.tsx?$/.test(name)) text = text.replace(/\/\*[\s\S]*?\*\/|(?<![:"'`\w])\/\/.*$/gm, (c) => c.replace(/[^\n]/g, " "));
    for (const m of text.matchAll(new RegExp(pattern, "g"))) {
      if (!allow(m, name)) errors.push(`${name}:${text.slice(0, m.index).split("\n").length}  ${message}: ${m[0].trim().slice(0, 80)}`);
    }
  }
}

// Generated files. The list of sounds is not in Git, so it may be missing, but it may not be old.
for (const script of ["timeline", "captions", ...(existsSync(resolve(root, "audio/build/sounds.json")) ? ["sounds"] : [])]) {
  const r = spawnSync(process.execPath, [`scripts/${script}.ts`, "--check"], { cwd: root, encoding: "utf8" });
  if (r.status !== 0) errors.push(`pnpm ${script}: ${r.stderr.trim()}`);
}

// Pictures. Only the brand marks and the plates of the Blender scene come from files; everything else is drawn in code.
const PICTURE = /\.(png|jpe?g|webp|gif|avif|bmp|svg|mp4|webm|mov)$/i;
const ALLOWED = /^(brand\/[\w${}.-]+\.svg|plates\/.+\.(png|webp|jpg)|audio\/mix\.wav)$/;
const all = files("src"), code = all.filter((f) => /\.tsx?$/.test(f));
for (const f of all) if (PICTURE.test(f)) errors.push(`${f}  a picture inside src`);
for (const f of files("public")) if (!ALLOWED.test(f.slice("public/".length)) && !f.startsWith("public/audio/") && f !== "public/plates/.gitignore") errors.push(`${f}  only brand marks, Blender plates and the mix belong in public`);
matches(code, /staticFile\(([^)]*\)?)/, "file that is not a brand mark or a plate", (m, name) => {
  // The path itself, or a helper of the same file that builds it.
  const helper = /^(\w+)\(/.exec(m[1]!)?.[1];
  const source = helper ? (new RegExp(`const ${helper} = [^\\n]*?=> (.*)`).exec(readFileSync(resolve(root, name), "utf8"))?.[1] ?? "") : m[1]!;
  const path = /^(["'`])(.*?)\1/.exec(source)?.[2];
  if (path === undefined || !ALLOWED.test(path)) return false;
  if (!path.includes("$") && !path.startsWith("audio/") && !existsSync(resolve(root, "public", path))) errors.push(`${m[0]}  missing in public`);
  return true;
});
matches(code, /<(Img|img|image|Video|video|OffthreadVideo|Html5Video|IFrame|iframe|canvas)\b[^>]*/, "picture without staticFile", (m) => m[1] === "Img" && m[0].includes("src={staticFile("));
matches(code, /\burl\((?!["']?#)[^)]*/, "picture in a style");
matches(code, /data:image[^"'`]*/, "picture in the code");
matches(code, /(?:from|import|require)\s*\(?\s*["'][^"']+\.(?:png|jpe?g|webp|gif|avif|bmp|svg|mp4|webm|mov)["']/, "imported picture");

// One clock.
matches(code, /\b(useCurrentFrame|<Sequence|Math\.random)\b|<(Sequence|Series|Loop)\b/, "time or chance outside lib/clock.tsx", (m, name) => name === "src/lib/clock.tsx" && m[0] === "useCurrentFrame");
matches(code, /\bnew Date\b|\bDate[.(]|\bperformance\.now\b|\bset(?:Timeout|Interval)\b|\brequestAnimationFrame\b/, "real time");
matches(code, /\b(?:transition|animation)(?:Duration|Name)?\s*:\s*["'`]|@keyframes/, "CSS that runs by itself");
// Times of the film are a single digit of minutes; `4:12` in `app.js:4:12` and a time of day are not.
matches([...code, "script/screenplay.json"], /(?<![\w:.])\d:[0-5]\d(?![\w:]|\.\d|\s*[AP]M)/, "film time that is not from clock()");

// Sounds.
registerHooks({ resolve: (id, context, next) => { try { return next(id, context); } catch (e) { if (id.startsWith(".")) return next(`${id}.ts`, context); throw e; } } });
for (const c of timeline.chapters) {
  let sounds: Plan["sounds"] = [];
  // `at()` stops a plan that reaches beyond its beat; the other rules are still worth reading then.
  try { ({ plan: { sounds } } = (await import(`../src/chapters/${c.id}/plan.ts`)) as { plan: Plan }); } catch (e) { errors.push(`src/chapters/${c.id}/plan.ts  ${(e as Error).message}`); }
  for (const s of sounds) if (!(s.at >= c.from && s.at < c.to)) errors.push(`src/chapters/${c.id}/plan.ts  ${s.kind} at ${s.at} is outside ${c.from}-${c.to}`);
}

// Reading time: 0.35 s per word and one second to find the text.
const words = (text: string) => text.split(/\s+/).filter((w) => /\w/.test(w)).length;
for (const b of timeline.beats) {
  const n = Math.max(words(`${b.title} ${b.note ?? ""}`), words(b.captions?.join(" ") ?? ""));
  const has = (b.to - b.from) / timeline.fps, needs = n * 0.35 + 1;
  if (has < needs) warnings.push(`${b.id}  ${n} words need ${needs.toFixed(1)} s and have ${has.toFixed(1)} s`);
}

// Secrets and private places. The only values that may look like one are the fixtures of the contract.
const row = /^\| Fixtures \|.*$/m.exec(readFileSync(resolve(root, "docs/CONTRACT.md"), "utf8"))?.[0] ?? "";
const FIXTURES = [...row.matchAll(/`([^`]+)`/g)].map((m) => m[1]!.replace(/^https:\/\/|\/mcp$/g, ""));
const texts = [...["src", "demo", "script", "captions", "docs"].flatMap(files), "README.md"].filter((f) => /^\.(tsx?|mjs|js|json|md|html|css|srt|vtt|txt|ya?ml|py)$/.test(extname(f)));
const known = (m: RegExpExecArray) => FIXTURES.includes(m[0].replace(/^(.*-demo)\.trycloudflare\.com$/, (host, name: string) => (FIXTURES.includes(name) ? name : host)));
for (const name of texts) {
  const text = readFileSync(resolve(root, name), "utf8");
  const find = (pattern: RegExp, message: string, allow: (m: RegExpExecArray) => boolean = known) => {
    for (const m of text.matchAll(pattern)) {
      // The value itself stays out of the log.
      if (!allow(m)) errors.push(`${name}:${text.slice(0, m.index).split("\n").length}  ${message}: ${m[0].slice(0, 12)}…`);
    }
  };
  find(/\b(?:sk|pk|rk)-[\w-]{8,}|\bcmcp_\w{8,}|\btunnel_\w{6,}|\bgh[opsur]_\w{16,}|\bgithub_pat_\w+|\bxox[abps]-[\w-]+|\bAKIA[A-Z0-9]{12,}|\bAIza[\w-]{20,}|\beyJ[\w-]{10,}\.[\w-]+|-----BEGIN [A-Z ]*PRIVATE KEY/g, "looks like a secret");
  find(/\b[a-z0-9-]+\.trycloudflare\.com\b/g, "looks like a real tunnel address");
  find(/(?<![\w/.-])[A-Za-z0-9_-]{32,}(?![\w/.-])/g, "looks like a random token", (m) => known(m) || !(/[a-z]/.test(m[0]) && /[A-Z]/.test(m[0]) && (m[0].match(/\d/g) ?? []).length > 3));
  find(/[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/gi, "e-mail address", (m) => /@(?:[\w-]+\.)*example\.(?:com|org|net)$/i.test(m[0]));
  find(/\b[A-Za-z]:(?:\\{1,2}|\/)(?:Users|Project)\b\S*|(?<![\w.])\/(?:home|Users)\/[\w.-]+/g, "private path");
}

for (const w of warnings) process.stdout.write(`  warn  ${w}\n`);
for (const e of errors) process.stdout.write(`  FAIL  ${e}\n`);
process.stdout.write(`${errors.length} errors, ${warnings.length} warnings\n`);
process.exit(errors.length ? 1 : 0);
