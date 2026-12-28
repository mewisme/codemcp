import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// What the packaging scripts refuse to ship (scripts/components.mjs, native-binaries.mjs, workflow-policy.mjs, check-node-floor.mjs).
const root = resolve(import.meta.dirname, "..", "..");
const script = async <T>(name: string): Promise<T> => (await import(pathToFileURL(join(root, "scripts", name)).href)) as T;

interface Package { type: string; name: string; version: string; license: string; repository?: string; firstParty?: boolean; author?: string; dir?: string }
type Components = Record<string, { sha256: string; packages: Package[] }>;
interface Zip { file(name: string, data: Buffer | string): Zip; remove(name: string): Zip; generateAsync(o: { type: "nodebuffer" }): Promise<Buffer> }

const { peImports, elfRequirements, nativeProblems } = await script<{ peImports(b: Buffer): string[]; elfRequirements(b: Buffer): { needed: string[]; versions: { name: string; weak: boolean }[] }; nativeProblems(b: Buffer, platform: string): string[] }>("native-binaries.mjs");
const { componentProblems, digest, licenceNotices, npmPackages, publicPackage, sbomComponents, sbomProblems } = await script<{
  componentProblems(zip: Zip): Promise<string[]>; digest(b: Buffer | string): string; licenceNotices(p: Package[]): string; npmPackages(modules: string[]): Package[]; publicPackage(p: Package): Package;
  sbomComponents(lists: Components[]): { purl: string }[]; sbomProblems(sbom: { components: { purl: string }[] }, lists: Components[]): string[];
}>("components.mjs");
const JSZip = createRequire(join(root, "package.json"))("jszip") as { new (): Zip };

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "cm-packaging-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A 64-bit PE file with one section that imports `imports` and delay-imports `delayed`. */
function pe(imports: string[], delayed: string[] = []): Buffer {
  const b = Buffer.alloc(0x1000);
  const [header, optional, section, va, raw] = [0x80, 0x98, 0x188, 0x5000, 0x400];
  b.write("MZ", 0, "latin1");
  b.writeUInt32LE(header, 0x3c);
  b.write("PE", header, "latin1");
  b.writeUInt16LE(1, header + 6);
  b.writeUInt16LE(0xf0, header + 20);
  b.writeUInt16LE(0x20b, optional);
  b.writeUInt32LE(16, optional + 108);
  b.writeUInt32LE(0xc00, section + 8);
  b.writeUInt32LE(va, section + 12);
  b.writeUInt32LE(0xc00, section + 16);
  b.writeUInt32LE(raw, section + 20);
  let names = 0x800;
  const table = (index: number, at: number, size: number, field: number, dlls: string[]): void => {
    if (dlls.length === 0) return;
    b.writeUInt32LE(va + at, optional + 112 + index * 8);
    dlls.forEach((dll, i) => {
      b.writeUInt32LE(va + names, raw + at + i * size + field);
      b.write(`${dll}\0`, raw + names, "latin1");
      names += dll.length + 1;
    });
  };
  table(1, 0, 20, 12, imports);
  table(13, 0x400, 32, 4, delayed);
  return b;
}

/** A 64-bit ELF library that needs `libc.so.6` with the given symbol versions; a trailing `?` marks a weak one. */
function elf(versions: string[], needed = ["libc.so.6"]): Buffer {
  const b = Buffer.alloc(0x2000);
  const base = 0x10000; // file offset 0 is loaded here, so an address is never an offset
  const [strings, dynamic, verneed] = [0x1000, 0x400, 0x800];
  let end = 1;
  const str = (s: string): number => { const at = end; b.write(`${s}\0`, strings + at, "latin1"); end += s.length + 1; return at; };
  b.writeUInt32BE(0x7f454c46, 0);
  b[4] = 2;
  b[5] = 1;
  b.writeBigUInt64LE(64n, 32);
  b.writeUInt16LE(56, 54);
  b.writeUInt16LE(2, 56);
  const segment = (i: number, type: number, offset: number, size: number): void => {
    const p = 64 + i * 56;
    b.writeUInt32LE(type, p);
    b.writeBigUInt64LE(BigInt(offset), p + 8);
    b.writeBigUInt64LE(BigInt(base + offset), p + 16);
    b.writeBigUInt64LE(BigInt(size), p + 32);
  };
  const tags = [...needed.map((n) => [1, str(n)]), [5, base + strings], [0x6ffffffe, base + verneed], [0, 0]];
  segment(0, 1, 0, b.length);
  segment(1, 2, dynamic, tags.length * 16);
  tags.forEach(([k, v], i) => { b.writeBigUInt64LE(BigInt(k!), dynamic + i * 16); b.writeBigUInt64LE(BigInt(v!), dynamic + i * 16 + 8); });
  b.writeUInt32LE(str("libc.so.6"), verneed + 4);
  b.writeUInt32LE(16, verneed + 8);
  versions.forEach((v, i) => {
    const at = verneed + 16 + i * 16;
    b.writeUInt16LE(v.endsWith("?") ? 2 : 0, at + 4);
    b.writeUInt32LE(str(v.replace("?", "")), at + 8);
    b.writeUInt32LE(i + 1 < versions.length ? 16 : 0, at + 12);
  });
  return b;
}

describe("native binaries", () => {
  it("refuses a Windows binary that needs the Visual C++ runtime, also when it is loaded late", () => {
    expect(nativeProblems(pe(["KERNEL32.dll", "VCRUNTIME140.dll"]), "win32")).toEqual([expect.stringContaining("VCRUNTIME140.dll")]);
    expect(nativeProblems(pe(["KERNEL32.dll"], ["MSVCP140.dll"]), "win32")).toEqual([expect.stringContaining("MSVCP140.dll")]);
    expect(nativeProblems(pe(["KERNEL32.dll", "api-ms-win-crt-heap-l1-1-0.dll"], ["dbghelp.dll"]), "win32")).toEqual([]);
  });

  it("refuses a Linux binary that needs a newer glibc than 2.17, unless the need is weak", () => {
    expect(nativeProblems(elf(["GLIBC_2.2.5", "GLIBC_2.17", "GLIBC_2.39?"]), "linux")).toEqual([]);
    expect(nativeProblems(elf(["GLIBC_2.2.5", "GLIBC_2.18"]), "linux")).toEqual([expect.stringContaining("GLIBC_2.18")]);
    expect(nativeProblems(elf(["GLIBC_ABI_DT_RELR"]), "linux")).toEqual([expect.stringContaining("GLIBC_ABI_DT_RELR")]);
    expect(nativeProblems(elf(["GLIBC_2.4"], ["libc.so.6", "libssl.so.3"]), "linux")).toEqual([expect.stringContaining("libssl.so.3")]);
  });

  it("reads a real program of this machine, and refuses what is no program", () => {
    const node = readFileSync(process.execPath);
    if (process.platform === "win32") expect(peImports(node).map((n) => n.toLowerCase())).toContain("kernel32.dll");
    if (process.platform === "linux") expect(elfRequirements(node)).toMatchObject({ needed: expect.arrayContaining(["libc.so.6"]), versions: expect.arrayContaining([expect.objectContaining({ name: expect.stringMatching(/^GLIBC_2\./) })]) });
    for (const platform of ["win32", "linux"]) expect(nativeProblems(Buffer.from("MZ"), platform)).toEqual([expect.stringContaining("cannot be read")]);
  });
});

/** The packages the pages are made from, found the way the bundler reports them. */
const app = join(root, "extensions", "codemcp");
const resolveIn = createRequire(join(app, "package.json")).resolve;
const pagePackages = (): Package[] => npmPackages([join(app, "src", "webview", "control-center.tsx"), resolveIn("react"), `${resolveIn("radix-ui")}?v=1`, "\0virtual:runtime"]);

describe("bundled packages", () => {
  /** A package as package.mjs lays it out, with `packages` in its Control Center page. */
  function zipOf(packages: Package[], notices = licenceNotices(packages)): Zip {
    const js = "page";
    const components: Components = { "extension/dist/app/control-center.js": { sha256: digest(js), packages: packages.map(publicPackage) } };
    return new JSZip().file("extension/package.json", JSON.stringify({ name: "codemcp", publisher: "mewisme", version: "0.0.0" }))
      .file("extension/dist/app/control-center.js", js).file("extension/dist/components.json", JSON.stringify(components)).file("extension/THIRD_PARTY_LICENSES.txt", notices);
  }

  it("reproduces the licence of every package, and names one that is missing", async () => {
    const packages = pagePackages();
    expect(packages.map((p) => p.name)).toEqual(expect.arrayContaining(["react", "radix-ui"]));
    expect(licenceNotices(packages)).toContain("Copyright (c) Meta Platforms, Inc. and affiliates.");
    expect(await componentProblems(zipOf(packages))).toEqual([]);
    const react = packages.find((p) => p.name === "react")!;
    expect(await componentProblems(zipOf(packages, licenceNotices(packages.filter((p) => p !== react))))).toEqual([expect.stringContaining(`npm react@${react.version} has no licence notice`)]);
  });

  it("finds the packages behind the style sheets, which the bundler does not report", () => {
    expect(npmPackages([join(app, "src", "theme", "globals.css")]).map((p) => p.name)).toEqual(["shadcn", "tailwindcss", "tw-animate-css"]);
  });

  it("does not take a listed package for covered when its licence text is gone", async () => {
    const packages = pagePackages();
    const notices = licenceNotices(packages);
    expect((await componentProblems(zipOf(packages, notices.slice(0, notices.indexOf("=====")))))).toHaveLength(packages.length);
  });

  it("refuses a bundle that is not the one its list was made from, and one with no list", async () => {
    const zip = zipOf(pagePackages()).file("extension/dist/app/control-center.js", "another page").file("extension/dist/app/sidebar.js", "x");
    expect(await componentProblems(zip)).toEqual([expect.stringContaining("control-center.js is not the file"), expect.stringContaining("sidebar.js is not listed")]);
  });

  it("verify-vsix fails on a missing notice and on a binary that needs the Visual C++ runtime", async () => {
    const zip = zipOf(pagePackages(), "").file("extension/bin/codemcp-gateway.exe", pe(["VCRUNTIME140.dll"]));
    writeFileSync(join(dir, "codemcp-0.0.0-win32-x64.vsix"), await zip.generateAsync({ type: "nodebuffer" }));
    const r = spawnSync(process.execPath, [join(root, "scripts", "verify-vsix.mjs"), dir], { encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/npm react@\S+ has no licence notice/);
    expect(r.stderr).toMatch(/codemcp-gateway\.exe imports VCRUNTIME140\.dll/);
  });

  it("writes the standard terms for a package without a licence file, and stops when it does not know them", () => {
    const plain = { type: "cargo", name: "tiny", version: "1.0.0", author: "Ada", dir };
    expect(licenceNotices([{ ...plain, license: "Apache-2.0 OR MIT" }])).toMatch(/Copyright \(c\) Ada\n\nPermission is hereby granted/);
    expect(licenceNotices([{ ...plain, license: "Apache-2.0 WITH LLVM-exception" }])).toMatch(/TERMS AND CONDITIONS FOR USE[\s\S]*LLVM Exceptions/);
    expect(() => licenceNotices([{ ...plain, license: "MPL-2.0" }])).toThrow(/tiny@1\.0\.0/);
    mkdirSync(join(dir, "vendor", "zlib"), { recursive: true });
    writeFileSync(join(dir, "vendor", "zlib", "LICENSE"), "terms of the C library");
    expect(licenceNotices([{ ...plain, license: "MIT" }])).toContain("terms of the C library");
  });

  it("puts every bundled npm package and crate into the SBOM", () => {
    const list: Components = { page: { sha256: "", packages: [...pagePackages(), { type: "npm", name: "@scope/x", version: "1.0.0", license: "MIT" }, { type: "cargo", name: "tokio", version: "1.0.0", license: "MIT" }] } };
    const components = sbomComponents([list, list]);
    const purls = components.map((c) => c.purl);
    expect(purls).toEqual(expect.arrayContaining([expect.stringMatching(/^pkg:npm\/react@/), expect.stringMatching(/^pkg:npm\/radix-ui@/), "pkg:npm/%40scope/x@1.0.0", "pkg:cargo/tokio@1.0.0"]));
    expect(new Set(purls).size).toBe(purls.length);
    expect(sbomProblems({ components }, [list])).toEqual([]);
    expect(sbomProblems({ components: components.filter((c) => !c.purl.startsWith("pkg:npm/react@")) }, [list])).toEqual([expect.stringContaining("pkg:npm/react@")]);
  });
});

describe("release workflow", () => {
  it("runs only locked programs in a job that can publish", async () => {
    const { unlockedPublishCommands } = await script<{ unlockedPublishCommands(workflow: string): string[] }>("workflow-policy.mjs");
    const job = (permission: string, run: string): string => `jobs:\n  publish:\n    permissions:\n      id-token: ${permission}\n    steps:\n      - run: |\n          set -e\n          ${run}\n`;
    for (const run of ["npx --yes ovsx@1.4.0 publish", "env -u X npx ovsx", "pnpm dlx ovsx publish", "npm install -g ovsx"]) expect(unlockedPublishCommands(job("write", run)), run).toHaveLength(1);
    expect(unlockedPublishCommands(job("write", "pnpm exec ovsx publish"))).toEqual([]);
    expect(unlockedPublishCommands(job("none", "npx x"))).toEqual([]);
    expect(unlockedPublishCommands("permissions: write-all\njobs:\n  a:\n    steps:\n      - run: npx x\n")).toHaveLength(1);
    const workflows = join(root, ".github", "workflows");
    for (const f of readdirSync(workflows)) expect(unlockedPublishCommands(readFileSync(join(workflows, f), "utf8")), f).toEqual([]);
  });

  it("does not take a commit for tested when a file CI depends on was renamed to an ignored name", () => {
    const git = (...args: string[]): string => {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd: dir, encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    const commit = (message: string): string => { git("add", "-A"); git("commit", "-q", "-m", message); return git("rev-parse", "HEAD"); };
    const gate = (sha: string, green: string[]) => spawnSync(process.execPath, [join(root, "scripts", "release-gate.mjs"), sha], { cwd: dir, encoding: "utf8", input: green.join("\n") });
    git("init", "-q");
    writeFileSync(join(dir, "build.mjs"), "needed by CI\n".repeat(20));
    const green = commit("tested");
    writeFileSync(join(dir, "CHANGELOG.md"), "text\n");
    const docs = commit("docs only");
    expect(gate(green, [green]).status).toBe(0);
    expect(gate(docs, [green]).status).toBe(0);
    expect(gate(docs, []).stderr).toContain("No green vscode-ci run");
    git("mv", "build.mjs", "SUPPORT.md");
    const renamed = gate(commit("rename"), [green]);
    expect(renamed.status).toBe(1);
    expect(renamed.stderr).toContain("build.mjs");
  }, 30_000);

  it("publishes only what a registry lacks, and stops when it has other bytes", async () => {
    const { missingFiles, vsixSums } = await script<{ vsixSums(text: string): { name: string }[]; missingFiles(registry: string, files: unknown[], fetch: (url: string) => Promise<Response>): Promise<{ name: string }[]> }>("published-vsix.mjs");
    const files = vsixSums(`${digest("windows")}  codemcp-1.2.3-win32-x64.vsix\n${digest("linux")}  codemcp-1.2.3-linux-x64.vsix\n${digest("x")}  SBOM.cdx.json\n`);
    expect(files.map((f) => f.name)).toEqual(["codemcp-1.2.3-win32-x64.vsix", "codemcp-1.2.3-linux-x64.vsix"]);
    const serving = (windows: string, status = 404) => async (url: string): Promise<Response> => (url.includes("win32-x64") ? new Response(windows) : new Response("", { status }));
    for (const registry of ["microsoft", "open-vsx"]) {
      expect((await missingFiles(registry, files, serving("windows"))).map((f) => f.name)).toEqual(["codemcp-1.2.3-linux-x64.vsix"]);
      await expect(missingFiles(registry, files, serving("something else"))).rejects.toThrow(/another codemcp-1\.2\.3-win32-x64\.vsix/);
      await expect(missingFiles(registry, files, serving("windows", 503))).rejects.toThrow(/503/);
    }
    expect(() => vsixSums("nothing")).toThrow();
  });
});

describe("version sync", () => {
  const files = ["package.json", "packages/protocol/package.json", "extensions/codemcp/package.json", "integration-tests/package.json", "Cargo.toml", "Cargo.lock", "scripts/sync-versions.mjs"];
  const sync = (...args: string[]) => spawnSync(process.execPath, [join(dir, "scripts", "sync-versions.mjs"), ...args], { encoding: "utf8" });

  it("sets the version in a Cargo.lock with CRLF line endings, and refuses a lock file it does not understand", () => {
    for (const f of files) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      copyFileSync(join(root, f), join(dir, f));
    }
    for (const f of ["Cargo.toml", "Cargo.lock"]) writeFileSync(join(dir, f), readFileSync(join(dir, f), "utf8").replace(/\r?\n/g, "\r\n"));
    expect(sync("--set", "98.7.6").status).toBe(0);
    const lock = readFileSync(join(dir, "Cargo.lock"), "utf8");
    expect(lock).toContain('name = "codemcp-gateway"\r\nversion = "98.7.6"\r\n');
    expect(lock.replaceAll("\r\n", "")).not.toContain("\n");
    expect(sync("--check")).toMatchObject({ status: 0, stdout: expect.stringContaining("Cargo.lock:codemcp-gateway") });
    writeFileSync(join(dir, "Cargo.lock"), "version = 4\n");
    for (const args of [["--check"], ["--set", "1.0.0"]]) expect(sync(...args)).toMatchObject({ status: 1, stderr: expect.stringContaining("no first-party crate") });
    expect(readFileSync(join(dir, "package.json"), "utf8")).toContain('"version": "98.7.6"'); // nothing was written
  });
});

describe("type checking", () => {
  it("checks every extension test in exactly one project", () => {
    const list = (file: string, key: string): string[] => ((JSON.parse(readFileSync(join(app, file), "utf8")) as Record<string, string[]>)[key]!).filter((f) => f.startsWith("test/")).sort();
    expect(list("tsconfig.webview.json", "include")).toEqual(list("tsconfig.json", "exclude"));
  });
});

describe("Node floor", () => {
  it("refuses an API newer than the Node of the oldest supported editor", async () => {
    const { nodeFloorProblems } = await script<{ nodeFloorProblems(files?: string[]): string[] }>("check-node-floor.mjs");
    const file = join(dir, "x.ts");
    writeFileSync(file, 'import { availableParallelism, getBuiltinModule } from "node:os";\nexport const a = [URL.canParse("x"), fetch("x"), new URL("https://x"), availableParallelism, getBuiltinModule];\n');
    const problems = nodeFloorProblems([file]);
    expect(problems).toEqual([expect.stringContaining("getBuiltinModule"), expect.stringContaining("canParse")]);
  }, 60_000);
});
