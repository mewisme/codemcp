import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

// ASM-11: the VSIX carries only worker code; Bun and the asset cache are provisioned at run time.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const { forbiddenRuntimeAsset } = (await import(pathToFileURL(join(root, "scripts", "vsix-policy.mjs")).href)) as { forbiddenRuntimeAsset: (n: string) => string | undefined };
const JSZip = createRequire(join(root, "package.json"))("jszip") as { new (): { file(n: string, d: Buffer | string): void; generateAsync(o: { type: "nodebuffer" }): Promise<Buffer> } };

describe("VSIX contents policy", () => {
  it("names Bun binaries, release archives and the asset cache as forbidden", () => {
    for (const n of ["extension/bin/bun", "extension/bin/bun.exe", "extension/runtime/BUN.EXE", "extension/native/bunx", "extension/assets/bun/bun-windows-x64.zip", "extension/x/bun-linux-x64-baseline.zip", "extension/assets/bun/state.json", "extension/assets/bun/.lock", "extension/a/.staging/1/archive.partial", "extension/SHASUMS256.txt", "extension/assets/bun/1.4.5/linux-x64/abc/.codemcp-install.json"]) {
      expect(forbiddenRuntimeAsset(n), n).toBeTypeOf("string");
    }
  });

  it("allows ordinary extension files, including ones with 'bun' in their name", () => {
    for (const n of ["extension/dist/extension.js", "extension/bin/codemcp-gateway.exe", "extension/native/win32-x64.node", "extension/dist/workspace/assets/manager.js", "extension/media/bundle.css", "extension/l10n/bundle.l10n.vi.json", "extension/docs/bunny.md"]) {
      expect(forbiddenRuntimeAsset(n), n).toBeUndefined();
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
