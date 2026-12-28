import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

// the VSIX carries only worker code; Bun and the asset cache are provisioned at run time.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const { forbiddenRuntimeAsset, isExpectedFile, isRuntimeBinary } = (await import(pathToFileURL(join(root, "scripts", "vsix-policy.mjs")).href)) as { forbiddenRuntimeAsset: (n: string) => string | undefined; isExpectedFile: (n: string) => boolean; isRuntimeBinary: (n: string) => boolean };
const JSZip = createRequire(join(root, "package.json"))("jszip") as { new (): { file(n: string, d: Buffer | string): void; generateAsync(o: { type: "nodebuffer" }): Promise<Buffer> } };

describe("VSIX contents policy", () => {
  it("names Bun binaries, release archives and the asset cache as forbidden", () => {
    for (const n of ["extension/bin/bun", "extension/bin/bun.exe", "extension/runtime/BUN.EXE", "extension/native/bunx", "extension/assets/bun/bun-windows-x64.zip", "extension/x/bun-linux-x64-baseline.zip", "extension/assets/bun/state.json", "extension/assets/bun/.lock", "extension/a/.staging/1/archive.partial", "extension/SHASUMS256.txt", "extension/assets/bun/1.4.5/linux-x64/abc/.codemcp-install.json"]) {
      expect(forbiddenRuntimeAsset(n), n).toBeTypeOf("string");
    }
  });

  it("names the dev-control helper as forbidden", () => {
    for (const n of ["extension/integration-tests/dev-control/extension.js", "extension/dev-control/core.cjs"]) expect(forbiddenRuntimeAsset(n), n).toBeTypeOf("string");
  });

  it("names the Camoufox browser, its bundle, release archives and program files as forbidden", () => {
    for (const n of ["extension/bin/camoufox.exe", "extension/bin/camoufox", "extension/bin/camoufox-bin", "extension/browser/CAMOUFOX.EXE", "extension/Camoufox.app/Contents/MacOS/camoufox", "extension/Camoufox.app/Contents/Info.plist", "extension/x/camoufox-152.0.4-beta.30-win.x86_64.zip", "extension/x/camoufox-152.0.4-beta.30-lin.arm64.zip", "extension/camoufox.cfg", "extension/browser/omni.ja", "extension/fonts/../camoucfg.jvv", "extension/bin/camoucat.exe", "extension/bin/camoucat", "extension/Camoucat.app/Contents/Info.plist", "extension/x/camoucat-159.0-beta.48-win.x86_64.zip"]) {
      expect(forbiddenRuntimeAsset(n), n).toBeTypeOf("string");
    }
  });

  it("allows ordinary extension files, including ones with 'bun' in their name", () => {
    for (const n of ["extension/dist/extension.js", "extension/bin/codemcp-gateway.exe", "extension/native/win32-x64.node", "extension/dist/workspace/assets/manager.js", "extension/media/bundle.css", "extension/l10n/bundle.l10n.vi.json", "extension/docs/bunny.md", "extension/docs/camoufox.md", "extension/dist/workspace/assets/camoufox.js", "extension/dist/ui/camoufox-assets.js", "extension/l10n/camoufox.json"]) {
      expect(forbiddenRuntimeAsset(n), n).toBeUndefined();
    }
  });

  it("treats the shipped worker scripts as plain text and Bun, Node and native libraries under eval as binaries", () => {
    for (const n of ["extension/dist/eval/bun-worker.js", "extension/dist/eval/python/runner.py", "extension/dist/extension.js", "extension/native/win32-x64.node"]) expect(isRuntimeBinary(n), n).toBe(false);
    for (const n of ["extension/bin/bun", "extension/bin/bun.exe", "extension/runtime/node.exe", "extension/dist/eval/helper.exe", "extension/dist/eval/lib.so"]) expect(isRuntimeBinary(n), n).toBe(true);
  });

  it("expects only the files the package needs, so an unlisted runtime or cache is refused", () => {
    for (const n of ["[Content_Types].xml", "extension/package.nls.vi.json", "extension/bin/codemcp-gateway", "extension/native/darwin-arm64.node.sha256", "extension/dist/app/assets/sidebar.css", "extension/dist/eval/python/runner.py", "extension/media/branding/codemcp-icons.woff"]) {
      expect(isExpectedFile(n), n).toBe(true);
    }
    for (const n of ["extension/bin/python.exe", "extension/python/lib/os.py", "extension/dist/eval/python/python312.dll", "extension/bin/chrome.exe", "extension/media/cache/3f9a1c", "extension/dist/app/runtime.zip", "extension/grammars/rust.wasm"]) {
      expect(isExpectedFile(n), n).toBe(false);
    }
  });

  it("verify-vsix fails a package that contains a Camoufox browser, naming the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-vsix-"));
    try {
      for (const name of ["extension/bin/camoufox.exe", "extension/Camoufox.app/Contents/MacOS/camoufox"]) {
        const zip = new JSZip();
        zip.file("extension/package.json", JSON.stringify({ name: "codemcp", publisher: "mewisme", version: "0.0.0" }));
        zip.file(name, Buffer.from("MZ"));
        writeFileSync(join(dir, "codemcp-0.0.0-win32-x64.vsix"), await zip.generateAsync({ type: "nodebuffer" }));
        const r = spawnSync(process.execPath, [join(root, "scripts", "verify-vsix.mjs"), dir], { encoding: "utf8" });
        expect(r.status, name).not.toBe(0);
        expect(r.stderr, name).toContain(name);
        expect(r.stderr, name).toMatch(/Camoufox/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verify-vsix fails a package that contains a Bun executable, naming the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-vsix-"));
    try {
      const zip = new JSZip();
      zip.file("extension/package.json", JSON.stringify({ name: "codemcp", publisher: "mewisme", version: "0.0.0" }));
      zip.file("extension/bin/bun.exe", Buffer.from("MZ"));
      writeFileSync(join(dir, "codemcp-0.0.0-win32-x64.vsix"), await zip.generateAsync({ type: "nodebuffer" }));
      const r = spawnSync(process.execPath, [join(root, "scripts", "verify-vsix.mjs"), dir], { encoding: "utf8" });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/extension\/bin\/bun\.exe is a Bun executable/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
