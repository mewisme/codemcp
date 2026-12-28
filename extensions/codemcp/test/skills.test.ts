// Real skill directories in temp folders, including hostile ones.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { discoverSkills, parseFrontmatter, readSkill } from "../src/workspace/skills.js";
import { canLinkFiles } from "./support/links.js";

let base: string;
let proj: string;
let proj2: string;
let home: string;
let outside: string;
const skill = (dir: string, name: string, fm: string, body = "Body text\n", extra: Record<string, string> = {}): void => {
  const d = join(dir, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "SKILL.md"), `---\n${fm}\n---\n${body}`);
  for (const [f, c] of Object.entries(extra)) {
    mkdirSync(join(d, ...f.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(d, ...f.split("/")), c);
  }
};

describe("containment and CodeMCP directories", () => {
  let root: string;
  let dir: string;
  let user: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "cm-skills2-"));
    [root, user] = [join(dir, "root"), join(dir, "user")];
    skill(join(dir, "elsewhere"), "stolen", "name: stolen\ndescription: outside the root");
    mkdirSync(join(root, ".claude"), { recursive: true });
    symlinkSync(join(dir, "elsewhere"), join(root, ".claude", "skills"), "junction");
    skill(join(root, ".cm", "skills"), "own", "name: own\ndescription: project-local", "body", { ".env": "TOKEN=1", "keys/server.pem": "PEM", "ok.txt": "fine" });
    skill(join(root, ".github", "skills"), "own", "name: own\ndescription: shared");
    skill(join(user, ".copilot", "skills"), "mine", "name: mine\ndescription: personal");
    skill(join(user, ".cm", "skills"), "mine", "name: mine\ndescription: codemcp global");
    skill(join(user, ".cm", "skills"), "global-only", "name: global-only\ndescription: codemcp global");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("refuses a skills directory linked out of the root, and orders .cm first and ~/.cm last", async () => {
    const { skills, problems } = await discoverSkills([{ index: 0, path: root }], user);
    expect(skills.map((s) => [s.name, s.description])).toEqual([["own", "project-local"], ["mine", "personal"], ["global-only", "codemcp global"]]);
    expect(problems.map((p) => p.location)).toEqual([".claude/skills"]);
  });

  it("neither lists nor returns credential files inside a skill", async () => {
    const { skills } = await discoverSkills([{ index: 0, path: root }], undefined);
    expect((await readSkill(skills, "own", undefined)).resources).toEqual(["ok.txt"]);
    for (const resource of [".env", "keys/server.pem"]) await expect(readSkill(skills, "own", resource)).rejects.toThrow(/credentials/);
  });
});

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-skills-"));
  [proj, proj2, home, outside] = ["p1", "p2", "home", "outside"].map((n) => join(base, n)) as [string, string, string, string];
  for (const d of [proj, proj2, home, outside]) mkdirSync(d, { recursive: true });
  writeFileSync(join(outside, "secret.txt"), "OUTSIDE SECRET");
  skill(join(proj, ".github", "skills"), "deploy", "name: deploy\ndescription: Deploy the app. Use when asked to ship.\nargument-hint: [env]", "# Deploy\nRun the pipeline.\n", { "scripts/run.sh": "echo hi", "ref/notes.md": "notes" });
  skill(join(proj, ".claude", "skills"), "deploy", "name: deploy\ndescription: Claude copy of deploy");
  skill(join(proj, ".agents", "skills"), "lint", "name: lint\ndescription: >\n  Lint the project\n  and report.\nuser-invocable: false\ndisable-model-invocation: true");
  skill(join(proj2, ".github", "skills"), "deploy", "name: deploy\ndescription: second root deploy");
  skill(join(proj2, ".github", "skills"), "only-two", "name: only-two\ndescription: only in root two");
  skill(join(home, ".copilot", "skills"), "deploy", "name: deploy\ndescription: personal deploy");
  skill(join(home, ".copilot", "skills"), "personal-only", "name: personal-only\ndescription: personal skill", "personal body", { "res.txt": "personal resource", "bin.dat": "a\0b" });
  // hostile / invalid ones
  skill(join(proj, ".github", "skills"), "bad-name", "name: Bad_Name\ndescription: x");
  skill(join(proj, ".github", "skills"), "mismatch", "name: other\ndescription: x");
  skill(join(proj, ".github", "skills"), "no-desc", "name: no-desc");
  skill(join(proj, ".github", "skills"), "anchors", "name: anchors\ndescription: &a boom");
  skill(join(proj, ".github", "skills"), "aliasing", "name: aliasing\ndescription: *a");
  skill(join(proj, ".github", "skills"), "nested", "name: nested\ndescription: x\nmeta:\n  key: value");
  mkdirSync(join(proj, ".github", "skills", "empty-dir"), { recursive: true });
  symlinkSync(outside, join(proj, ".github", "skills", "linked-out"), "junction");
  symlinkSync(outside, join(proj, ".github", "skills", "deploy", "escape-dir"), "junction");
  if (canLinkFiles) symlinkSync(join(outside, "secret.txt"), join(proj, ".github", "skills", "deploy", "escape.txt"), "file");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const discover = () => discoverSkills([{ index: 0, path: proj }, { index: 1, path: proj2 }], home);

describe("discovery and precedence", () => {
  it("skips CodeMCP's own directories when the capability infrastructure is off", async () => {
    const root = join(base, "switch");
    skill(join(root, ".cm", "skills"), "owner", "name: owner\ndescription: cm");
    skill(join(root, ".agents", "skills"), "shared", "name: shared\ndescription: shared");
    const off = await discoverSkills([{ index: 0, path: root }], undefined, false);
    expect(off.skills.map((s) => s.name)).toEqual(["shared"]);
    const on = await discoverSkills([{ index: 0, path: root }], undefined);
    expect(on.skills.map((s) => s.name)).toEqual(["owner", "shared"]);
  });

  it("resolves name clashes per root: project over personal, then .github > .claude > .agents", async () => {
    const { skills } = await discover();
    expect(skills.map((s) => `${s.name}@${s.root ?? "~"}`).sort()).toEqual(["deploy@0", "deploy@1", "lint@0", "only-two@1", "personal-only@~"]);
    const byName = Object.fromEntries(skills.filter((s) => s.root !== 1).map((s) => [s.name, s]));
    expect(byName["deploy"]).toMatchObject({ scope: "project", root: 0, location: ".github/skills/deploy", description: "Deploy the app. Use when asked to ship.", argumentHint: "[env]" });
    expect(byName["deploy"]!.shadows).toEqual([".claude/skills/deploy", "~/.copilot/skills/deploy"]);
    expect(byName["lint"]).toMatchObject({ description: "Lint the project and report.", userInvocable: false, disableModelInvocation: true });
    expect(byName["personal-only"]).toMatchObject({ scope: "personal", location: "~/.copilot/skills/personal-only" });
    expect(skills.every((s) => !s.location.includes(base))).toBe(true);
  });

  it("reports invalid skills and never loads them", async () => {
    const { skills, problems } = await discover();
    const bad = problems.map((p) => p.location);
    for (const l of ["bad-name", "mismatch", "no-desc", "anchors", "aliasing", "nested"]) expect(bad, l).toContain(`.github/skills/${l}`);
    expect(skills.some((s) => ["bad-name", "mismatch", "anchors", "aliasing", "nested"].includes(s.name))).toBe(false);
    expect(problems.find((p) => p.location.endsWith("/anchors"))!.reason).toMatch(/anchors|aliases|tags/);
    expect(bad).not.toContain(".github/skills/empty-dir");
    expect(bad).toContain(".github/skills/linked-out");
  });

  it("returns nothing for missing locations and tolerates roots without a path (virtual file systems)", async () => {
    const r = await discoverSkills([{ index: 0, path: undefined }, { index: 1, path: join(base, "nope") }], undefined);
    expect(r).toEqual({ skills: [], problems: [] });
  });
});

describe("readSkill", () => {
  it("progressive disclosure: body plus a resource list, slash activation, no resource contents", async () => {
    const { skills } = await discover();
    const r = await readSkill(skills, "/deploy", undefined, undefined, 0);
    expect(r.body).toBe("# Deploy\nRun the pipeline.\n");
    expect(r.resources).toEqual(expect.arrayContaining(["scripts/run.sh", "ref/notes.md"]));
    expect(r.resources).not.toContain("SKILL.md");
    expect(r.resources!.some((x) => x.startsWith("escape"))).toBe(false);
    expect(JSON.stringify(r)).not.toContain(base);
    await expect(readSkill(skills, "nope", undefined)).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("reads text resources inside the skill and nothing else", async () => {
    const { skills } = await discover();
    expect((await readSkill(skills, "deploy", "ref/notes.md", undefined, 0)).text).toBe("notes");
    expect((await readSkill(skills, "personal-only", "res.txt")).text).toBe("personal resource");
    for (const bad of ["../../outside/secret.txt", "/etc/passwd", "..\\x", "%2e%2e/x", "SKILL.md/../../x"]) {
      await expect(readSkill(skills, "deploy", bad, undefined, 0), bad).rejects.toMatchObject({ code: "InvalidRequest" });
    }
    await expect(readSkill(skills, "personal-only", "bin.dat")).rejects.toMatchObject({ message: expect.stringContaining("binary") });
    await expect(readSkill(skills, "deploy", "scripts", undefined, 0)).rejects.toMatchObject({ message: expect.stringContaining("not a regular file") });
  });
});

describe("links out of a skill", () => {
  // "not found" is InvalidRequest too: the reason proves that the link was there and was refused.
  const refuses = async (resource: string): Promise<void> => {
    await expect(readSkill((await discover()).skills, "deploy", resource, undefined, 0)).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringMatching(/outside/) });
  };
  it("refuses a file behind a linked folder", () => refuses("escape-dir/secret.txt"));
  it.skipIf(!canLinkFiles)("refuses a linked file", () => refuses("escape.txt"));
});

describe("skills of the same name in two folders", () => {
  it("refuses an unqualified name with the candidates, and reads the folder asked for", async () => {
    const { skills } = await discover();
    const label = (i: number): string => `${["app", "api"][i]!} (root ${i})`;
    await expect(readSkill(skills, "deploy", undefined, undefined, undefined, label)).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringMatching(/app \(root 0\).*api \(root 1\)/) });
    expect((await readSkill(skills, "deploy", undefined, undefined, 1)).root).toBe(1);
  });

  it("reads a name only one folder has without a root, and the personal one for a folder without it", async () => {
    const { skills } = await discoverSkills([{ index: 0, path: proj }, { index: 1, path: join(base, "switch") }], home);
    expect(await readSkill(skills, "deploy", undefined)).toMatchObject({ scope: "project", root: 0 });
    expect(await readSkill(skills, "deploy", undefined, undefined, 1)).toMatchObject({ scope: "personal" });
  });
});

describe("parseFrontmatter", () => {
  it("handles quotes, block scalars and CRLF, and rejects structural trickery", () => {
    const f = parseFrontmatter('---\r\nname: "quoted-name"\r\ndescription: |\r\n  line one\r\n  line two\r\nother: \'single\'\r\n---\r\nbody\r\n');
    expect(f.fields).toEqual({ name: "quoted-name", description: "line one\nline two", other: "single" });
    expect(f.body).toBe("body\n");
    for (const bad of ["no frontmatter", "---\nname: x", "---\nname: a\nname: b\n---\n", "---\n- a\n- b\n---\n", "---\nkey: !!python/object x\n---\n", "---\n<<: *base\n---\n", "---\n  indented: x\n---\n", "---\nname:x\n---\n"]) {
      expect(() => parseFrontmatter(bad), bad).toThrow();
    }
    expect(() => parseFrontmatter(`---\nname: a\n${"x: y\n".repeat(3000)}---\n`)).toThrow(/too large|duplicate/);
  });
});
