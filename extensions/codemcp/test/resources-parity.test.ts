// The Rust gateway advertises resource families; the workspace host implements them. Neither list may grow alone.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CATALOG } from "../src/workspace/catalog.js";
import { READ_DELEGATES, resourceHandlers } from "../src/workspace/resources.js";
import { compileTemplate, overlaps } from "../src/workspace/resource-uri.js";

const here = dirname(fileURLToPath(import.meta.url));
const rs = readFileSync(join(here, "../../../crates/gateway/src/resources.rs"), "utf8");
const families = [...rs.matchAll(/family!\(\s*"([a-z.]+)",\s*"([^"]+)",\s*"([^"]+)",\s*"[^"]+",\s*"([^"]+)"\s*\)/g)].map((m) => ({ id: m[1]!, uri: m[2]!, mime: m[4]! }));

describe("resource families", () => {
  it("are the same in the gateway's list and in the host's handlers, with the same media types", () => {
    expect(families.length).toBeGreaterThan(20);
    // the families the gateway answers itself (the tool catalogue) have no host handler
    const local = [...rs.matchAll(/GATEWAY_LOCAL: &\[&str\] = &\[([^\]]*)\]/g)].flatMap((m) => [...m[1]!.matchAll(/"([a-z.]+)"/g)].map((x) => x[1]!));
    expect(local.length).toBeGreaterThan(0);
    for (const id of local) expect(families.map((f) => f.id), id).toContain(id);
    const host = resourceHandlers().map((h) => ({ id: h.id, uri: h.template, mime: h.mimeType }));
    expect(host.sort((a, b) => a.id.localeCompare(b.id))).toEqual(families.filter((f) => !local.includes(f.id)).sort((a, b) => a.id.localeCompare(b.id)));
  });

  it("have unique ids and no two templates that could match one URI", () => {
    const hs = resourceHandlers();
    expect(new Set(hs.map((h) => h.id)).size).toBe(hs.length);
    const ts = hs.map((h) => compileTemplate(h.template));
    for (const [i, a] of ts.entries()) for (const b of ts.slice(i + 1)) expect(overlaps(a, b), `${a.source} vs ${b.source}`).toBe(false);
  });

  it("read only through tools that are read-only in the catalogue", () => {
    for (const t of READ_DELEGATES) {
      expect(CATALOG[t], t).toBeDefined();
      expect(CATALOG[t]!.category, t).toBe("read");
    }
    for (const forbidden of ["process_cancel", "subagent_start", "subagent_cancel", "git_commit_apply", "write_file", "edit_apply", "run_command", "process_start", "execute", "memory_save"]) expect(READ_DELEGATES as readonly string[]).not.toContain(forbidden);
  });
});
