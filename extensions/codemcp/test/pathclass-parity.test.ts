// The gateway refuses tools that cannot be confined to an agent's path policy; the host enforces the policy for the
// rest. Both keep a table of tool classes, and the two must agree exactly.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { gatewayLocalPathClasses, pathClassTable } from "../src/workspace/catalog.js";

const here = dirname(fileURLToPath(import.meta.url));
const rs = readFileSync(join(here, "../../../crates/gateway/src/managed_authority.rs"), "utf8");
const block = /pub const PATH_CLASSES[^=]*= &\[([\s\S]*?)\n\];/.exec(rs)?.[1] ?? "";
const gateway = new Map([...block.matchAll(/\("([a-z_]+)", PathClass::(Aware|Pure|Unconfinable)\)/g)].map((m) => [m[1]!, m[2]!.toLowerCase()]));
// Operations the host serves for the extension's own UI; the gateway never advertises them to an MCP client.
const INTERNAL = /^(agent_task_|operations_)/;

describe("path classes", () => {
  it("are the same in the gateway's table and in the host's catalogue", () => {
    expect(gateway.size).toBeGreaterThan(90);
    const host = new Map<string, string>([...pathClassTable(), ...gatewayLocalPathClasses()]);
    for (const [name, cls] of gateway) expect(host.get(name), name).toBe(cls);
    for (const name of host.keys()) if (!INTERNAL.test(name)) expect(gateway.has(name), `${name} is missing in the gateway table`).toBe(true);
  });
});
