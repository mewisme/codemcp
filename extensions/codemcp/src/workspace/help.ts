import { ProtocolError } from "@codemcp/protocol";
import type { CapabilityRow } from "./capabilities.js";
import { HELP_DIGEST, HELP_GUIDES, type HelpGuide } from "./prompt-bundle.generated.js";
import { renderTemplate, PromptRenderError, type RenderVars } from "./prompt-render.js";

/** What the host knows about itself right now. Attested by this process, never taken from a caller. */
export interface HostStatus {
  trusted: boolean;
  remoteName: string | null;
  rows: CapabilityRow[];
}

/** State of one eval runtime as `execute_status` reports it. */
export interface RuntimeFact {
  runtime: string;
  state: string;
  version?: string | undefined;
  reason?: string | undefined;
}

export const HELP_URI_PREFIX = "codemcp://help/";

/** Digest of every embedded prompt entry; equals the gateway's `manifest_digest()` (tests compare both with prompts/manifest.json). */
export const helpDigest = (): string => HELP_DIGEST;

export const helpGuides = (): readonly HelpGuide[] => HELP_GUIDES;

export const helpGuide = (id: string): HelpGuide | undefined => HELP_GUIDES.find((g) => g.id === id);

const describe = (r: RuntimeFact | undefined): { ready: boolean; text: string } => {
  if (r === undefined) return { ready: false, text: "unknown" };
  const detail = [r.version, r.reason].filter((x): x is string => typeof x === "string" && x.length > 0).join("; ");
  return { ready: r.state === "ready", text: detail.length > 0 ? `${r.state} (${detail})` : r.state };
};

/** The variables of the status guide: facts about this host only (see GUIDE_VARIABLES in crates/prompts/src/vars.rs). */
export function statusVars(h: HostStatus, runtimes: readonly RuntimeFact[]): RenderVars {
  const row = (id: string): CapabilityRow | undefined => h.rows.find((r) => r.id === id);
  const py = describe(runtimes.find((r) => r.runtime === "python"));
  const bun = describe(runtimes.find((r) => r.runtime === "bun"));
  const shown = h.rows.filter((r) => r.id !== "host.trust" && r.id !== "host.remote");
  return {
    trusted: h.trusted,
    location: h.remoteName === null ? "local workspace" : `remote workspace (${h.remoteName})`,
    nativeLoaded: row("host.native")?.state === "available",
    artifacts: row("host.artifacts")?.state === "available",
    pythonReady: py.ready,
    python: py.text,
    bunReady: bun.ready,
    bun: bun.text,
    features: shown.map((r) => `${r.label}: ${r.state}`),
    problems: shown.filter((r) => r.state !== "available").map((r) => `${r.label}: ${r.state}${r.reason ? ` (${r.reason})` : ""}`),
  };
}

/** The text of a guide: verbatim, or rendered from the host facts when the guide is a template. */
export async function renderHelp(id: string, facts: () => Promise<{ host: HostStatus; runtimes: readonly RuntimeFact[] } | undefined>): Promise<{ text: string; revision: string }> {
  const g = helpGuide(id);
  if (g === undefined) throw new ProtocolError("InvalidRequest", "unknown help guide; read codemcp://help/index");
  if (!g.template) return { text: g.body, revision: g.revision };
  const f = await facts();
  if (f === undefined) throw new ProtocolError("UnsupportedCapability", "this host cannot report its status");
  try {
    return { text: renderTemplate(g.body, statusVars(f.host, f.runtimes)), revision: g.revision };
  } catch (e) {
    if (e instanceof PromptRenderError) throw new ProtocolError("Internal", `help guide ${id} could not be rendered`);
    throw e;
  }
}
