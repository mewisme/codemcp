import { describe, expect, it } from "vitest";
import type { Row } from "../src/ui/presentation/blocks.js";
import { channelBadge, channelCounts, channelFacts } from "../src/ui/presentation/channels.js";
import { diagnostics } from "../src/ui/presentation/system-pages.js";
import type { Snapshot } from "../src/ui/status.js";
import { snap, state } from "./support/ui-state.js";

const tunnels: { openai: NonNullable<Snapshot["openai"]>; cloudflare: NonNullable<Snapshot["cloudflare"]> } = { openai: { enabled: true, hasCredential: true, tunnelId: "tunnel_demo", state: "connected" }, cloudflare: { namedEnabled: true, hasNamedToken: true, named: { configured: true, state: "ready" }, quick: { configured: false } } };

const tunnelRow = (patch: Parameters<typeof snap>[0]): Row => diagnostics(state({ snapshot: snap(patch) })).flatMap((b) => (b.t === "rows" ? b.items : [])).find((r) => r.id === "tunnels")!;
const inner = (row: Row): Row[] => row.body!.flatMap((b) => (b.t === "rows" ? b.items : []));

describe("channel states", () => {
  it("counts what is there, whatever order the facts arrive in", () => {
    const facts = channelFacts(state({ snapshot: snap(tunnels) })).filter((f) => f.id !== "local");
    expect(channelBadge(facts)).toMatchObject({ label: "2 active · 1 off", tone: "ok" });
    expect(channelBadge([...facts].reverse())).toEqual(channelBadge(facts));
    expect(channelCounts([...facts].reverse())).toEqual(channelCounts(facts));
  });
  it("tells off, not configured, stale and unavailable apart", () => {
    const states = (patch: Parameters<typeof snap>[0]) => channelFacts(state({ snapshot: snap(patch) })).map((f) => f.state);
    expect(states({})).toEqual(["off", "unconfigured", "unconfigured", "off"]);
    expect(states({ ...tunnels, cloudflare: { ...tunnels.cloudflare, stale: true } })).toEqual(["off", "active", "stale", "stale"]);
    expect(states({ link: { state: "failed", reason: "cannot start" } })).toEqual(["unavailable", "unavailable", "unavailable", "unavailable"]);
  });
});

describe("the remote tunnels in Diagnostics", () => {
  it("shows a group count that matches its rows", () => {
    const row = tunnelRow(tunnels);
    expect(row.status?.label).toBe("2 active · 1 off");
    expect(inner(row).map((r) => r.status?.tone)).toEqual(["ok", "ok", "neutral"]);
  });
  it("keeps the healthy tunnels visible when one fails", () => {
    const row = tunnelRow({ ...tunnels, openai: { ...tunnels.openai, state: "authFailed" } });
    expect(row.status).toMatchObject({ label: "1 active · 1 blocked · 1 off", tone: "error" });
    expect(inner(row).map((r) => r.title)).toEqual(["OpenAI", "Cloudflare Named", "Cloudflare Quick"]);
    expect(inner(row)[1]?.status?.tone).toBe("ok");
  });
});
