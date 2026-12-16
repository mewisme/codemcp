import type { NativeState } from "@codemcp/protocol";
import type { NativeApi } from "./native.js";

/**
 * What this workspace host can do right now, as a read-only list for the editor user. Each row says where the fact comes from
 * and, when something is not fully available, why. Nothing here grants anything: tools are admitted by the gateway, whose
 * tool registry stays the only authority, and this list never names a tool.
 */
export type CapabilityState = "available" | "degraded" | "unavailable" | "disabled";

export interface CapabilityRow {
  id: string;
  domain: "capabilities";
  label: string;
  /** Where the fact was read from. */
  source: "native-module" | "workspace-host" | "editor";
  state: CapabilityState;
  reason?: string;
}

export interface HostFacts {
  native: { state: NativeState; api?: NativeApi | undefined };
  trusted: boolean;
  remoteName: string | null;
  artifactsEnabled: boolean;
}

export function hostCapabilities(f: HostFacts): CapabilityRow[] {
  const api = f.native.api;
  const nativeOk = f.native.state.state === "loaded" && api !== undefined;
  const needsNative = (id: string, label: string, present: boolean): CapabilityRow => ({ id, domain: "capabilities", label, source: "native-module", state: nativeOk && present ? "available" : "unavailable", ...(nativeOk && present ? {} : { reason: nativeOk ? "this native module is older than the extension and lacks it" : `the native module is ${f.native.state.state}${f.native.state.reason ? ` (${f.native.state.reason})` : ""}` }) });
  const rows: CapabilityRow[] = [
    { id: "host.trust", domain: "capabilities", label: "Workspace trust", source: "editor", state: f.trusted ? "available" : "degraded", ...(f.trusted ? {} : { reason: "this workspace is not trusted: only workspace_info works" }) },
    { id: "host.native", domain: "capabilities", label: "Native module", source: "native-module", state: nativeOk ? "available" : "unavailable", ...(nativeOk ? {} : { reason: `state: ${f.native.state.state}${f.native.state.reason ? ` (${f.native.state.reason})` : ""}` }) },
    needsNative("host.ast", "Syntax-aware search, outline and rewrite", typeof api?.astSearch === "function"),
    needsNative("host.astCache", "Parse cache for syntax queries", api?.AstCache !== undefined),
    needsNative("host.vcs", "Git hunk, plan and commit rules", typeof api?.vcsParseDiff === "function"),
    needsNative("host.edit", "Anchored edits and diffs", typeof api?.editDiff === "function"),
    needsNative("host.regex", "Linear-time regular-expression search", api?.RegexSearch !== undefined),
    needsNative("host.minimizer", "Command output condensing", typeof api?.minimizeOutput === "function"),
    needsNative("host.memory", "Workspace memory", api?.MemoryStore !== undefined),
    needsNative("host.plans", "Work plans", api?.PlanStore !== undefined),
    needsNative("host.agents", "Chat task engine", api?.AgentEngine !== undefined),
    needsNative("host.isolation", "Isolated copies for experiments", typeof api?.isolationCreate === "function"),
    { id: "host.changes", domain: "capabilities", label: "Change journal (who edited which lines)", source: "workspace-host", state: "available" },
    { id: "host.artifacts", domain: "capabilities", label: "Stored output of long runs", source: "workspace-host", state: f.artifactsEnabled ? "available" : "unavailable", ...(f.artifactsEnabled ? {} : { reason: "no private storage directory was given to this host; long output stays truncated" }) },
    { id: "host.remote", domain: "capabilities", label: f.remoteName === null ? "Local workspace" : `Remote workspace (${f.remoteName})`, source: "editor", state: "available" },
  ];
  return rows;
}
