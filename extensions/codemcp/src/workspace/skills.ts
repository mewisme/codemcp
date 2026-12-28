import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import { join, sep } from "node:path";
import { ProtocolError } from "@codemcp/protocol";
import { globalConfigDir } from "./capabilities/layout.js";
import { canonicalSegments, isInside, isSensitivePath, SENSITIVE_MESSAGE, splitRelative } from "./fsguard.js";

/**
 * Conventional skill directories (VS Code Agent Skills): project first, then personal; earlier wins on a name clash.
 * `.cm` is the owner's project-local override and precedes the shared ones; `~/.cm/skills` comes after the personal ones.
 */
export const PROJECT_DIRS = [".cm/skills", ".github/skills", ".claude/skills", ".agents/skills"] as const;
export const PERSONAL_DIRS = [".copilot/skills", ".claude/skills", ".agents/skills"] as const;

export interface SkillInfo {
  name: string;
  description: string;
  scope: "project" | "personal";
  /** Root index for project skills. */
  root?: number | undefined;
  /** Location label: `<dir>/<name>` relative to the root or home (never an absolute path). */
  location: string;
  argumentHint?: string | undefined;
  userInvocable: boolean;
  disableModelInvocation: boolean;
  context?: string | undefined;
  /** SHA-256 of SKILL.md: changes whenever the instructions or their metadata change. */
  revision: string;
  /** Lower-precedence skills of the same name that this one hides. */
  shadows: string[];
  /** Absolute directory (host-internal, not returned to callers). */
  dir: string;
}

export interface SkillProblem {
  location: string;
  reason: string;
}

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_FILE = 256 * 1024;
const MAX_FRONTMATTER = 8 * 1024;
const MAX_PER_DIR = 200;

export interface Frontmatter {
  fields: Record<string, string>;
  body: string;
}

/**
 * Strict, tiny frontmatter reader. Only top-level `key: value` lines are understood (plain, single- or double-quoted
 * scalars and `|` / `>` block scalars). Anchors, aliases, tags, merge keys, flow collections as values and nesting are
 * not interpreted, so a malicious file cannot expand, alias or execute anything: it is rejected or read as text.
 */
export function parseFrontmatter(src: string): Frontmatter {
  const bad = (m: string) => new ProtocolError("InvalidRequest", m);
  const text = src.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) throw bad("SKILL.md must start with YAML frontmatter (---)");
  const end = text.indexOf("\n---", 4);
  if (end < 0) throw bad("frontmatter is not closed with ---");
  const header = text.slice(4, end);
  if (header.length > MAX_FRONTMATTER) throw bad("frontmatter is too large");
  const after = text.slice(end + 4);
  const body = after.startsWith("\n") ? after.slice(1) : after.startsWith("---") ? after : after;
  const fields: Record<string, string> = {};
  const lines = header.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (/^\s/.test(line)) throw bad("nested or indented frontmatter is not supported");
    const m = /^([A-Za-z][A-Za-z0-9_-]*):(?:\s+(.*)|\s*)$/.exec(line);
    if (!m) throw bad("frontmatter line is not 'key: value'");
    const key = m[1]!;
    if (key in fields) throw bad(`duplicate frontmatter key ${key}`);
    let value = (m[2] ?? "").trimEnd();
    if (/^[&*!]/.test(value) || key === "<<") throw bad("YAML anchors, aliases and tags are not allowed");
    if (value === "|" || value === ">" || /^[|>][+-]?$/.test(value)) {
      const folded = value.startsWith(">");
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]!) || lines[i + 1] === "")) block.push(lines[++i]!.replace(/^\s+/, ""));
      value = (folded ? block.join(" ").replace(/\s+/g, " ") : block.join("\n")).trim();
    } else if ((value.startsWith('"') && value.endsWith('"') && value.length >= 2) || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)) {
      value = value.slice(1, -1);
    }
    fields[key] = value;
  }
  return { fields, body };
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return (await fsp.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => e.name).sort();
  } catch {
    return [];
  }
}

async function realpathOrUndefined(p: string): Promise<string | undefined> {
  try {
    return await fsp.realpath(p);
  } catch {
    return undefined;
  }
}

export const revisionOfBytes = (b: Uint8Array): string => `sha256:${createHash("sha256").update(b).digest("hex")}`;

export interface DiscoverResult {
  skills: SkillInfo[];
  problems: SkillProblem[];
}

const caseInsensitive = process.platform === "win32" || process.platform === "darwin";

/**
 * Discovers skills in precedence order: project roots (by index, `.cm` > `.github` > `.claude` > `.agents`), then
 * personal, then the global CodeMCP directory (only when personal skills are readable at all, i.e. `home` is given).
 * One entry per root and name; a personal skill is listed while some root has no project skill of its name.
 * `codemcp` false (the capability infrastructure is off) leaves CodeMCP's own `.cm` and `~/.cm` directories out.
 */
export async function discoverSkills(roots: { index: number; path: string | undefined }[], home: string | undefined, codemcp = true): Promise<DiscoverResult> {
  const skills: SkillInfo[] = [];
  const problems: SkillProblem[] = [];
  const projects = Math.max(1, roots.length);
  const places: { scope: "project" | "personal"; root?: number; base: string; rel: string; label: string }[] = [];
  for (const r of roots) if (r.path) for (const rel of PROJECT_DIRS) if (codemcp || rel !== ".cm/skills") places.push({ scope: "project", root: r.index, base: r.path, rel, label: rel });
  if (home) {
    for (const rel of PERSONAL_DIRS) places.push({ scope: "personal", base: home, rel, label: `~/${rel}` });
    const global = globalConfigDir(process.env, home);
    if (codemcp && global.dir !== undefined) places.push({ scope: "personal", base: global.dir, rel: "skills", label: `${global.label}/skills` });
  }
  for (const p of places) {
    const skillsDir = join(p.base, ...p.rel.split("/"));
    const skillsReal = await realpathOrUndefined(skillsDir);
    if (!skillsReal) continue;
    // A repository must not reach outside its root through a linked skills directory. Personal directories are the
    // user's own and are often links into a dotfiles checkout.
    if (p.scope === "project") {
      const rootReal = await realpathOrUndefined(p.base);
      if (!rootReal || !isInside(rootReal, skillsReal, caseInsensitive, sep)) {
        problems.push({ location: p.label, reason: "the skills directory is a link that leaves the workspace root" });
        continue;
      }
    }
    for (const name of (await listDir(skillsDir)).slice(0, MAX_PER_DIR)) {
      const location = `${p.label}/${name}`;
      const dir = join(skillsDir, name);
      const dirReal = await realpathOrUndefined(dir);
      if (!dirReal || !isInside(skillsReal, dirReal, caseInsensitive, sep)) {
        problems.push({ location, reason: "the skill directory is a link that leaves the skills directory" });
        continue;
      }
      const file = join(dirReal, "SKILL.md");
      let size: number;
      try {
        const st = await fsp.lstat(file);
        if (!st.isFile()) throw new Error("not a file");
        size = st.size;
      } catch {
        continue; // not a skill
      }
      if (size > MAX_FILE) {
        problems.push({ location, reason: "SKILL.md is too large" });
        continue;
      }
      try {
        const source = await fsp.readFile(file);
        const { fields } = parseFrontmatter(source.toString("utf8"));
        const fname = fields["name"] ?? "";
        const description = fields["description"] ?? "";
        if (!NAME_RE.test(fname) || fname.length > 64) throw new Error("name must be lowercase letters, digits and hyphens (max 64)");
        if (fname !== name) throw new Error("name must match the directory name");
        if (description.length === 0 || description.length > 1024) throw new Error("description is required (max 1024 characters)");
        const bool = (k: string, d: boolean): boolean => (fields[k] === "true" ? true : fields[k] === "false" ? false : d);
        const info: SkillInfo = { revision: revisionOfBytes(source), name, description, scope: p.scope, root: p.root, location, argumentHint: fields["argument-hint"], userInvocable: bool("user-invocable", true), disableModelInvocation: bool("disable-model-invocation", false), context: fields["context"], shadows: [], dir: dirReal };
        if (p.scope === "project") {
          // Each root keeps its own skill of a name: independent projects never hide each other.
          const own = skills.find((s) => s.name === name && s.root === p.root);
          if (own) own.shadows.push(location);
          else skills.push(info);
        } else {
          const above = skills.filter((s) => s.name === name);
          for (const s of above) s.shadows.push(location);
          // The personal skill stays readable for the roots that have no project skill of this name.
          if (!above.some((s) => s.scope === "personal") && above.length < projects) skills.push(info);
        }
      } catch (e) {
        problems.push({ location, reason: e instanceof Error ? e.message : "invalid skill" });
      }
    }
  }
  return { skills, problems };
}

/**
 * The skill `name` means. With `root`: that folder's project skill, else the personal one. Without: the project skill
 * when only one folder has it, else the personal one; several folders having their own is ambiguous.
 */
function selectSkill(skills: SkillInfo[], name: string, root: number | undefined, label: (root: number) => string): SkillInfo {
  let found = skills.filter((s) => s.name === name && s.scope === "project" && (root === undefined || s.root === root));
  // Two folders that reach one directory through a link hold one skill, not two.
  found = found.filter((s, i) => found.findIndex((o) => o.dir === s.dir) === i);
  if (found.length > 1) throw new ProtocolError("InvalidRequest", `several workspace folders have a skill named ${JSON.stringify(name)}; pass rootId (or root) to skill_read. Candidates: ${found.map((s) => `${label(s.root!)}: ${s.location}`).join("; ")}`);
  const skill = found[0] ?? skills.find((s) => s.name === name && s.scope === "personal");
  if (!skill) throw new ProtocolError("InvalidRequest", `no skill named ${JSON.stringify(name)}; use skill_list`);
  return skill;
}

const RESOURCE_LIMIT = 100;

async function walk(dir: string, rel: string, depth: number, out: string[]): Promise<void> {
  if (depth > 3 || out.length >= RESOURCE_LIMIT) return;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= RESOURCE_LIMIT) return;
    if (e.isSymbolicLink()) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) await walk(join(dir, e.name), r, depth + 1, out);
    else if (e.isFile() && r !== "SKILL.md" && !isSensitivePath(r.split("/"))) out.push(r);
  }
}

export interface SkillContent {
  name: string;
  location: string;
  scope: "project" | "personal";
  /** Root index of a project skill. */
  root?: number;
  revision: string;
  /** Set when the caller named a revision that is no longer the current one. */
  outdated?: boolean;
  body?: string;
  resources?: string[];
  resource?: string;
  text?: string;
  truncated: boolean;
}

/** Reads a skill's instructions, or one resource under its directory. Nothing is executed. */
export async function readSkill(skills: SkillInfo[], rawName: string, resource: string | undefined, expectedRevision?: string, root?: number, label: (root: number) => string = (i) => `root ${i}`): Promise<SkillContent> {
  const name = rawName.startsWith("/") ? rawName.slice(1) : rawName; // exact slash activation: "/skill-name"
  const skill = selectSkill(skills, name, root, label);
  // `stream` makes the decoder hold back a character the cut would split, instead of ending the text with a replacement character.
  const cap = (s: string): { s: string; truncated: boolean } => (Buffer.byteLength(s) > MAX_FILE ? { s: new TextDecoder("utf-8", { ignoreBOM: true }).decode(Buffer.from(s).subarray(0, MAX_FILE), { stream: true }), truncated: true } : { s, truncated: false });
  if (resource === undefined) {
    const file = join(skill.dir, "SKILL.md");
    // Checked again: it may have been replaced by a link or grown since discovery.
    const st = await fsp.lstat(file);
    if (!st.isFile() || st.size > MAX_FILE) throw new ProtocolError("InvalidRequest", "SKILL.md is no longer a readable file");
    const source = await fsp.readFile(file);
    const { body } = parseFrontmatter(source.toString("utf8"));
    const revision = revisionOfBytes(source);
    const resources: string[] = [];
    await walk(skill.dir, "", 0, resources);
    const c = cap(body);
    return { name: skill.name, location: skill.location, scope: skill.scope, ...(skill.root === undefined ? {} : { root: skill.root }), revision, ...(expectedRevision !== undefined && expectedRevision !== revision ? { outdated: true } : {}), body: c.s, resources, truncated: c.truncated };
  }
  const segs = splitRelative(resource);
  if (isSensitivePath(segs)) throw new ProtocolError("InvalidRequest", SENSITIVE_MESSAGE);
  const target = join(skill.dir, ...segs);
  const [real, base] = await Promise.all([realpathOrUndefined(target), realpathOrUndefined(skill.dir)]);
  if (!real || !base) throw new ProtocolError("InvalidRequest", "resource not found");
  const canonical = canonicalSegments(base, real, caseInsensitive, sep);
  if (!canonical) throw new ProtocolError("InvalidRequest", "resource resolves outside the skill directory");
  if (isSensitivePath(canonical)) throw new ProtocolError("InvalidRequest", SENSITIVE_MESSAGE);
  const st = await fsp.stat(real);
  if (!st.isFile()) throw new ProtocolError("InvalidRequest", "resource is not a regular file");
  if (st.size > 4 * MAX_FILE) throw new ProtocolError("InvalidRequest", "resource is too large");
  const bytes = await fsp.readFile(real);
  if (bytes.subarray(0, 8000).includes(0)) throw new ProtocolError("InvalidRequest", "resource looks binary; only text can be read");
  const c = cap(bytes.toString("utf8"));
  return { name: skill.name, location: skill.location, scope: skill.scope, ...(skill.root === undefined ? {} : { root: skill.root }), revision: skill.revision, ...(expectedRevision !== undefined && expectedRevision !== skill.revision ? { outdated: true } : {}), resource: segs.join("/"), text: c.s, truncated: c.truncated };
}
