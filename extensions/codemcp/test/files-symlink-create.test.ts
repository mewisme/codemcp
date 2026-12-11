// Creating a new path beneath a link: the credential rule and the root boundary apply to where the path really lands.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WorkspaceRoot } from "@codemcp/protocol";
import { recheckTarget, resolveTarget } from "../src/workspace/files.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { splitRelative } from "../src/workspace/fsguard.js";

let base: string;
let root: string;
let outside: string;
let roots: WorkspaceRoot[];
let linked = false;
const files = nodeFileAccess(new Map());

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-symc-"));
  root = join(base, "ws");
  outside = join(base, "outside");
  for (const d of [root, outside, join(root, ".ssh"), join(root, ".aws"), join(root, "plain")]) mkdirSync(d, { recursive: true });
  roots = [{ name: "r", uri: pathToFileURL(root).toString(), scheme: "file", authority: "", index: 0 }];
  try {
    // A 'junction' works for directories on Windows without elevation; on POSIX it is an ordinary symlink.
    symlinkSync(join(root, ".ssh"), join(root, "docs"), "junction");
    symlinkSync(join(root, ".aws"), join(root, "cloud"), "junction");
    symlinkSync(outside, join(root, "out"), "junction");
    symlinkSync(join(root, "plain"), join(root, "alias"), "junction");
    linked = true;
  } catch {
    /* links cannot be created here: the link cases are skipped */
  }
  writeFileSync(join(root, "plain", "x.txt"), "x");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("resolveTarget for a path that does not exist yet", () => {
  it("refuses a new credential file created through a link to a protected directory", async () => {
    if (!linked) return;
    await expect(resolveTarget(files, roots, "docs/id_rsa", 0, false)).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("credentials") });
    await expect(resolveTarget(files, roots, "docs/anything.txt", 0, false)).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(resolveTarget(files, roots, "cloud/credentials", 0, false)).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(resolveTarget(files, roots, "cloud/deeper/new/credentials", 0, false)).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("refuses a new path beneath a link that leaves the root", async () => {
    if (!linked) return;
    await expect(resolveTarget(files, roots, "out/new.txt", 0, false)).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringContaining("outside") });
    await expect(resolveTarget(files, roots, "out/a/b/new.txt", 0, false)).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("allows a new ordinary file beneath a link to an ordinary directory and in the root", async () => {
    if (!linked) return;
    const t = await resolveTarget(files, roots, "alias/fresh.txt", 0, false);
    expect(t).toMatchObject({ rel: "alias/fresh.txt", exists: false });
    expect(await resolveTarget(files, roots, "plain/deeper/fresh.txt", 0, false)).toMatchObject({ exists: false });
  });

  it("refuses the credential name itself even without links", async () => {
    await expect(resolveTarget(files, roots, "plain/.env", 0, false)).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(resolveTarget(files, roots, ".ssh/new_key", 0, false)).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});

describe("recheckTarget", () => {
  it("passes while nothing changed and refuses when a link to a protected place appeared before the change", async () => {
    const t = await resolveTarget(files, roots, "later/notes.txt", 0, false);
    await expect(recheckTarget(files, roots, t)).resolves.toBeUndefined();
    if (!linked) return;
    // `later` becomes a link to the protected directory between the check and the change
    symlinkSync(join(root, ".ssh"), join(root, "later"), "junction");
    await expect(recheckTarget(files, roots, t)).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("refuses when the path started to exist", async () => {
    const t = await resolveTarget(files, roots, "plain/appears.txt", 0, false);
    writeFileSync(join(root, "plain", "appears.txt"), "now here");
    await expect(recheckTarget(files, roots, t)).rejects.toMatchObject({ code: "Conflict" });
  });
});

describe("splitRelative after percent-decoding", () => {
  it.each(["%0a", "a%0Ab", "%00", "a%2fb%2f..%2f", "%2e%2e/x", "%2fetc/passwd", "%43%3a/x", "%5cwin", "%7e/x", "%68ttp%3a//x", "%2525252541", "a%250ab", "%252e%252e/x", "%25252e%25252e/x"])("rejects %s", (p) => {
    expect(() => splitRelative(p)).toThrow();
  });

  it("accepts ordinary names and one decoded layer", () => {
    expect(splitRelative("a/b%20c/d.txt")).toEqual(["a", "b c", "d.txt"]);
    expect(splitRelative("100%25/x")).toEqual(["100%", "x"]);
  });

  it("never returns a segment with a control character, a separator or a traversal, for any mix of encoded characters (deterministic fuzz)", () => {
    let seed = 0x9e3779b9;
    const next = (): number => {
      seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x297a2d39) | 0;
      return (seed >>> 0) / 0x100000000;
    };
    const atoms = ["a", "b", "%", "2", "5", "e", "f", "0", "c", "7", ".", "/", "%2e", "%2f", "%0a", "%00", "%5c", "%25", "%252e", "%3a", "%7e", "%20", "x.txt", "..", "\\", "\n"];
    let accepted = 0;
    for (let i = 0; i < 20000; i++) {
      const n = 1 + Math.floor(next() * 7);
      let p = "";
      for (let k = 0; k < n; k++) p += atoms[Math.floor(next() * atoms.length)]!;
      let segs: string[];
      try {
        segs = splitRelative(p);
      } catch {
        continue;
      }
      accepted++;
      for (const s of segs) {
        // eslint-disable-next-line no-control-regex
        expect(s, p).not.toMatch(/[\u0000-\u001f\u007f\\/]/);
        expect(s, p).not.toBe("..");
        expect(s, p).not.toBe(".");
        expect(s, p).not.toBe("");
        expect(s, p).not.toMatch(/%[0-9a-fA-F]{2}/);
      }
    }
    expect(accepted).toBeGreaterThan(0);
  });
});
