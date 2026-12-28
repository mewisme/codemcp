// Rich output on REAL kernels: pandas and polars tables, numpy arrays, matplotlib and PIL images, Bun records, bytes and Blobs, Markdown.
// The optional Python libraries are installed once into a TEMPORARY directory with pip (never into the repository or the user's
// environment) and put on the kernel's path by the cell; without them the same cells show the plain repr..
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { narrate } from "../src/workspace/eval/tools.js";
import { BUN_PATH, envelope, realRig, type RealRig } from "./support/eval-real.js";

const T = 120_000;
const SITE = join(tmpdir(), "cm-rich-site");
const LIBS = ["pandas", "matplotlib", "pillow", "numpy", "polars"];

function ensureLibs(): string | undefined {
  try {
    if (!existsSync(join(SITE, "pandas")) || !existsSync(join(SITE, "polars")) || !existsSync(join(SITE, "PIL"))) {
      mkdirSync(SITE, { recursive: true });
      execFileSync(process.platform === "win32" ? "python" : "python3", ["-m", "pip", "install", "--quiet", "--disable-pip-version-check", "--target", SITE, ...LIBS], { stdio: "pipe", timeout: 600_000 });
    }
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message.slice(0, 200) : "pip failed";
  }
}

const rigs: RealRig[] = [];
const rig = (): RealRig => {
  const r = realRig({ runtimes: ["python", "bun"] });
  rigs.push(r);
  return r;
};
afterAll(async () => {
  await Promise.all(rigs.map((r) => r.cleanup()));
}, T);

const WITH_LIBS = `import sys\nsys.path.insert(0, ${JSON.stringify(SITE)})\n`;
const pngMagic = (b64: string): boolean => Buffer.from(b64, "base64").subarray(0, 8).toString("hex") === "89504e470d0a1a0a";

describe("rich output of a Python cell when the libraries are installed", () => {
  const missing = ensureLibs();
  if (missing) process.stderr.write(`rich output tests with the optional libraries are skipped: ${missing}\n`);

  it.skipIf(missing !== undefined)("shows a pandas DataFrame as a bounded table with its shape and a text summary for the model", async () => {
    const r = rig();
    const out = await r.run("py", `${WITH_LIBS}import pandas as pd\npd.DataFrame({"a": range(1000), "b": [x / 3 for x in range(1000)], "c": ["row %d" % x for x in range(1000)], "d": [None] * 1000, "e": pd.date_range("2024-01-01", periods=1000), "f": [True] * 1000})`);
    expect(out.state).toBe("completed");
    expect(out.displays).toHaveLength(1);
    const d = out.displays[0]!;
    expect(d.type).toBe("table");
    const t = d.data as { columns: string[]; rows: unknown[][]; shape: number[]; truncated: boolean };
    expect(t.columns).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(t.shape).toEqual([1000, 6]);
    expect(t.truncated).toBe(true);
    expect(t.rows.length).toBeGreaterThan(0);
    expect(t.rows.length).toBeLessThanOrEqual(200);
    expect(t.rows[0]).toEqual([0, 0, "row 0", null, "2024-01-01T00:00:00.000", true]);
    expect(d.summary).toMatch(/pandas DataFrame: 1000 rows x 6 columns \(first 200 rows and 6 columns shown\)/);
    // The model reads the shape and a few rows, not the table.
    const text = narrate(out);
    expect(text).toContain("[table display: pandas DataFrame: 1000 rows x 6 columns");
    expect(text).toContain("a\tb\tc\td\te\tf");
    expect(text.length).toBeLessThan(2500);
  }, T);

  it.skipIf(missing !== undefined)("bounds the columns of a wide frame, shows a Series and a polars DataFrame, and keeps NaN out of the JSON", async () => {
    const r = rig();
    const wide = await r.run("py", `${WITH_LIBS}import pandas as pd, numpy as np\npd.DataFrame(np.arange(240).reshape(3, 80), columns=["c%d" % i for i in range(80)])`);
    const wt = wide.displays[0]!.data as { columns: string[]; shape: number[]; rows: unknown[][] };
    expect(wt.columns).toHaveLength(50);
    expect(wt.shape).toEqual([3, 80]);
    expect(wt.rows[0]).toHaveLength(50);
    const series = await r.run("py", `${WITH_LIBS}import pandas as pd\npd.Series([1.5, float("nan"), 3], name="s")`);
    expect(series.displays[0]).toMatchObject({ type: "table", data: { columns: ["s"], rows: [[1.5], [null], [3]], shape: [3, 1] } });
    const pl = await r.run("py", `${WITH_LIBS}import polars as pl\npl.DataFrame({"x": [1, 2, 3], "y": ["a", "b", None]})`);
    expect(pl.displays[0]).toMatchObject({ type: "table", summary: "polars DataFrame: 3 rows x 2 columns", data: { columns: ["x", "y"], rows: [[1, "a"], [2, "b"], [3, null]], shape: [3, 2] } });
  }, T);

  it.skipIf(missing !== undefined)("shows numpy arrays as JSON with dtype and shape, bounded, without NaN", async () => {
    const r = rig();
    const small = await r.run("py", `${WITH_LIBS}import numpy as np\nnp.array([[1.0, np.nan], [np.inf, 4.0]])`);
    expect(small.displays[0]).toMatchObject({ type: "json", data: { ndarray: true, dtype: "float64", shape: [2, 2], data: [[1, null], [null, 4]], truncated: false } });
    expect(small.displays[0]!.summary).toBe("numpy array of shape (2, 2) and dtype float64");
    const big = await r.run("py", `${WITH_LIBS}import numpy as np\nnp.arange(50000).reshape(500, 100)`);
    const d = big.displays[0]!;
    const data = d.data as { shape: number[]; data: number[]; truncated: boolean; flattened: boolean };
    expect(data).toMatchObject({ shape: [500, 100], truncated: true, flattened: true });
    expect(data.data).toHaveLength(1000);
    expect(d.summary).toContain("the first 1000 of 50000 elements");
  }, T);

  it.skipIf(missing !== undefined)("keeps every digit of 64-bit integers in frames and arrays, and shows nested cells without ending the kernel", async () => {
    const r = rig();
    const id = "1152921504606846977"; // 2**60 + 1
    const frame = await r.run("py", `${WITH_LIBS}import pandas as pd\npd.DataFrame({"id": [2**60 + 1, 7]})`);
    expect(frame.displays[0]).toMatchObject({ type: "table", data: { rows: [[id], [7]] } });
    const array = await r.run("py", `${WITH_LIBS}import numpy as np\nnp.array([2**60 + 1, 7])`);
    expect(array.displays[0]).toMatchObject({ type: "json", data: { data: [id, 7] } });
    const pl = await r.run("py", `${WITH_LIBS}import polars as pl\npl.DataFrame({"id": [2**60 + 1, 7]})`);
    expect(pl.displays[0]).toMatchObject({ type: "table", data: { rows: [[id], [7]] } });
    const nested = await r.run("py", `${WITH_LIBS}import pandas as pd\nv = 1\nfor _ in range(60):\n    v = [v]\npd.DataFrame({"v": [v]})`);
    expect(nested.state, nested.error?.message).toBe("completed");
  }, T);

  it.skipIf(missing !== undefined)("shows a matplotlib figure and a PIL image as PNG images, small ones inline", async () => {
    const r = rig();
    const fig = await r.run("py", `${WITH_LIBS}import matplotlib\nmatplotlib.use("agg")\nimport matplotlib.pyplot as plt\nfig, ax = plt.subplots(figsize=(3, 2))\nax.plot([1, 2, 3], [3, 1, 2])\nfig`);
    expect(fig.state).toBe("completed");
    // The explicit echo and the figure still open after the cell: both are the same plot, both images.
    expect(fig.displays.length).toBeGreaterThanOrEqual(1);
    const image = fig.displays[0]!;
    expect(image).toMatchObject({ type: "image", mime: "image/png" });
    expect(pngMagic(image.data as string)).toBe(true);
    expect(image.bytes).toBeLessThan(100_000);
    expect(image.summary).toMatch(/^matplotlib figure as a \d+x\d+ PNG of \d+ bytes$/);
    expect(narrate(fig)).toContain("[image display image/png");
    expect(narrate(fig)).not.toContain(String(image.data).slice(0, 40));
    const pil = await r.run("py", `${WITH_LIBS}from PIL import Image\nImage.new("RGB", (40, 30), (200, 10, 10))`);
    expect(pil.displays[0]).toMatchObject({ type: "image", mime: "image/png", summary: expect.stringMatching(/^PIL image 40x30 RGB as a 40x30 PNG/) });
    expect(pngMagic(pil.displays[0]!.data as string)).toBe(true);
  }, T);

  it.skipIf(missing !== undefined)("stores an image that does not fit inline as an artifact the owner can read in pages, and refuses everyone else", async () => {
    const r = rig();
    const e = envelope();
    const out = await r.run("py", `${WITH_LIBS}import os\nfrom PIL import Image\nImage.frombytes("RGB", (360, 360), os.urandom(360 * 360 * 3))`, { env: e });
    expect(out.state).toBe("completed");
    const d = out.displays[0]!;
    expect(d.type).toBe("artifact");
    expect(d.mime).toBe("image/png");
    expect(d.bytes).toBeGreaterThan(190_000);
    expect(d.data).toBeUndefined();
    expect(out.warnings.join(" ")).toMatch(/stored as artifact art-[0-9a-f]+: base64 text/);
    // The artifact is the base64 of a real PNG, readable page by page by its owner.
    let offset = 0;
    let all = "";
    for (let i = 0; i < 100; i++) {
      const page = await r.artifacts.read(e, d.artifactId!, offset, 64 * 1024);
      all += page.text;
      offset = page.nextOffset;
      if (page.eof) break;
    }
    expect(all.length).toBe(Math.ceil((d.bytes! * 4) / 3 / 4) * 4);
    expect(pngMagic(all)).toBe(true);
    await expect(r.artifacts.read(envelope({ callerId: "mallory" }), d.artifactId!, 0, 100)).rejects.toThrow(/no such artifact/);
    await expect(r.artifacts.read(envelope({ activationGeneration: 2 }), d.artifactId!, 0, 100)).rejects.toThrow(/no such artifact/);
    await expect(r.artifacts.read({ ...e, agentId: "run-1", attemptGeneration: 1 }, d.artifactId!, 0, 100)).rejects.toThrow(/no such artifact/);
    expect(narrate(out)).toContain(`[artifact ${d.artifactId} (image/png`);
  }, T);

  it.skipIf(missing !== undefined)("shows a figure too heavy for one frame by scaling it down, and says what it shows", async () => {
    const r = rig();
    const out = await r.run("py", `${WITH_LIBS}import os\nfrom PIL import Image\nImage.frombytes("RGB", (1500, 1500), os.urandom(1500 * 1500 * 3))`);
    const d = out.displays[0]!;
    expect(["image", "artifact"]).toContain(d.type);
    expect(d.summary).toMatch(/^PIL image 1500x1500 RGB as a \d+x\d+ PNG of \d+ bytes$/);
    const w = Number(/as a (\d+)x/.exec(d.summary!)![1]);
    expect(w).toBeLessThan(1500);
  }, T);
});

describe("a Python cell without the optional libraries", () => {
  it("shows plain data as JSON and anything else as its repr, and display_table still makes a table", async () => {
    const r = rig();
    const out = await r.run("py", `class Frame:\n    def __repr__(self):\n        return "<Frame rows=3>"\ndisplay(Frame())\ndisplay({"k": [1, 2]})\ndisplay_table([{"a": 1, "b": "x"}, {"a": 2}])\ndisplay_markdown("# Title\\n\\n<script>alert(1)</script>")`);
    expect(out.state).toBe("completed");
    expect(out.displays).toMatchObject([
      { type: "text", data: "<Frame rows=3>" },
      { type: "json", data: { k: [1, 2] } },
      { type: "table", summary: "records: 2 rows x 2 columns", data: { columns: ["a", "b"], rows: [[1, "x"], [2, null]], shape: [2, 2], truncated: false } },
      { type: "markdown", data: "# Title\n\n<script>alert(1)</script>" },
    ]);
  }, T);

  it("cuts a table that is too large for one display to fewer rows and says so, never to broken JSON", async () => {
    const r = rig();
    const out = await r.run("py", `display_table([{"id": i, "text": "x" * 80, "more": "y" * 80} for i in range(500)])`);
    const d = out.displays[0]!;
    const t = d.data as { rows: unknown[][]; shape: number[]; truncated: boolean };
    expect(t.shape).toEqual([500, 3]);
    expect(t.rows.length).toBeLessThan(200);
    expect(t.rows.length).toBeGreaterThan(10);
    expect(t.truncated).toBe(true);
    expect(out.warnings.join(" ")).toMatch(/a table display was cut to \d+ of 200 rows/);
  }, T);
});

const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

describe.skipIf(!BUN_PATH)("rich output of a Bun cell", () => {
  it("shows records as a table with their shape, bounded, and plain data as JSON", async () => {
    const r = rig();
    const out = await r.run("js", `const rows = Array.from({ length: 1500 }, (_, i) => ({ id: i, name: "n" + i, big: BigInt(i) }));\nrows`);
    expect(out.state).toBe("completed");
    const d = out.displays[0]!;
    expect(d.type).toBe("table");
    expect(d.summary).toBe("1500 rows x 3 columns (first 200 rows and 3 columns shown)");
    const t = d.data as { columns: string[]; rows: unknown[][]; shape: number[]; truncated: boolean };
    expect(t.columns).toEqual(["id", "name", "big"]);
    expect(t.shape).toEqual([1500, 3]);
    expect(t.rows[1]).toEqual([1, "n1", "1n"]);
    expect(t.rows.length).toBeLessThanOrEqual(200);
    const json = await r.run("js", `({ a: [1, 2, { b: null }], c: "x" })`);
    expect(json.displays[0]).toMatchObject({ type: "json", data: { a: [1, 2, { b: null }], c: "x" } });
    expect(narrate(out)).toContain("[table display: 1500 rows x 3 columns (first 200 rows and 3 columns shown)");
  }, T);

  it("shows image bytes and an image Blob as images and other bytes as a hex dump", async () => {
    const r = rig();
    const b64 = PNG_1X1.toString("base64");
    const out = await r.run("js", `const png = Uint8Array.from(atob(${JSON.stringify(b64)}), (c) => c.charCodeAt(0));\npng;\nawait output(new Blob([png], { type: "image/png" }));\ndisplay.image(png, "image/png", "again");\nnew Uint8Array([1, 2, 3, 4])`);
    expect(out.state).toBe("completed");
    // The echo of the last expression comes last; the earlier bare `png;` statement is not echoed.
    expect(out.displays.map((d) => d.type)).toEqual(["image", "image", "text"]);
    expect(out.displays[0]).toMatchObject({ mime: "image/png", data: b64, summary: `png image of ${PNG_1X1.byteLength} bytes` });
    expect(out.displays[1]).toMatchObject({ mime: "image/png", title: "again" });
    expect(out.displays[2]!.data).toBe("Uint8Array(4) 01 02 03 04");
    const jpeg = await r.run("js", `new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16])`);
    expect(jpeg.displays[0]).toMatchObject({ type: "image", mime: "image/jpeg" });
    const blob = await r.run("js", `new Blob(["not an image"], { type: "text/plain" })`);
    expect(blob.displays[0]).toMatchObject({ type: "text", data: expect.stringMatching(/^Blob\(12, text\/plain/) });
  }, T);

  it("stores a large image as an artifact and never puts untrusted Markdown through anything that renders it", async () => {
    const r = rig();
    const e = envelope();
    const big = await r.run("js", `const b = new Uint8Array(400000);\nb.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);\nfor (let i = 8; i < b.length; i++) b[i] = (i * 2654435761) >>> 24;\nb`, { env: e });
    expect(big.displays[0]).toMatchObject({ type: "artifact", mime: "image/png", bytes: 400000 });
    const page = await r.artifacts.read(e, big.displays[0]!.artifactId!, 0, 100);
    expect(Buffer.from(page.text, "base64").subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a".slice(0, Buffer.from(page.text, "base64").subarray(0, 8).length * 2));
    const md = await r.run("js", `display.markdown("# T\\n<img src=x onerror=alert(1)>")`);
    expect(md.displays[0]).toMatchObject({ type: "markdown", data: "# T\n<img src=x onerror=alert(1)>" });
    const text = narrate(md);
    expect(text).toContain("[markdown display]");
  }, T);
});

