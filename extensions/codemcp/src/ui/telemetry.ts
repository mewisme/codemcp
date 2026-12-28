import { onAttach, type Push } from "./own-settings.js";
import type { CompanionState } from "./status.js";
import type { Link } from "./supervisor.js";

/** Where the project lives, as the telemetry service knows it. */
export type TelemetryMode = "local" | "ssh" | "wsl" | "container";

/** An event only this window can know about; the gateway accepts a closed set of names and plain tokens. */
export interface WindowEvent {
  name: "install.completed" | "integration.bootstrap.completed" | "background.completed";
  feature: string;
  success: boolean;
  code?: string;
}

export function modeOf(remoteName: string | undefined): TelemetryMode {
  if (remoteName === undefined || remoteName === "") return "local";
  if (remoteName === "wsl") return "wsl";
  if (remoteName === "ssh-remote") return "ssh";
  if (/container|codespaces/.test(remoteName)) return "container";
  return "ssh";
}

/** Insiders builds carry `-insider` in their version (`1.97.0-insider`); the application name is never consulted. */
export function channelOf(version: string): "stable" | "insiders" {
  return /-insider/i.test(version) ? "insiders" : "stable";
}

export interface ConfigureInput {
  enabled: boolean;
  anonymousId: string;
  version: string;
  remoteName: string | undefined;
  osRelease: string;
}

/** What the gateway is told. The install id leaves this window only while the owner agrees. */
export function configurePayload(i: ConfigureInput): Record<string, unknown> {
  return {
    enabled: i.enabled,
    ...(i.enabled ? { anonymousId: i.anonymousId } : {}),
    channel: channelOf(i.version),
    runtimeVersion: i.version,
    osVersion: i.osRelease,
    mode: modeOf(i.remoteName),
  };
}

/**
 * The request that tells the gateway about telemetry. A setting nobody touched is not a choice, and the gateway may be sending with the
 * agreement given in another editor, so it is only asked then. Telemetry turned off in the editor itself is a choice.
 */
export function telemetryRequest(i: ConfigureInput & { chosen: boolean; editorAllows: boolean }, push: Push): { method: string; payload: Record<string, unknown> } {
  return i.chosen || !i.editorAllows
    ? { method: "telemetry.configure", payload: { ...configurePayload(i), ...onAttach(push) } }
    : { method: "telemetry.status", payload: {} };
}

/** The platform package this install runs, e.g. `win32-x64`. */
export function platformFeature(platform: string, arch: string): string {
  return `${platform}-${arch}`.toLowerCase().replace(/[^a-z0-9._-]/g, "-");
}

/** The first activation of a version is an install (or an update), once. */
export function installEvent(lastVersion: string | undefined, version: string, platform: string, arch: string): WindowEvent | undefined {
  if (lastVersion === version) return undefined;
  return { name: "install.completed", feature: platformFeature(platform, arch), success: true };
}

/** The workspace companion came up (or did not): the first answer after `connecting`. */
export function bootstrapEvent(companion: CompanionState): WindowEvent | undefined {
  switch (companion.state) {
    case "connecting":
    case "disconnected":
      return undefined;
    case "connected":
      return companion.hello.native.state === "unavailable"
        ? { name: "integration.bootstrap.completed", feature: "native", success: false, code: "unavailable" }
        : { name: "integration.bootstrap.completed", feature: "native", success: true };
    case "incompatible":
      return { name: "integration.bootstrap.completed", feature: "bridge", success: false, code: "unsupported" };
    case "missing":
      return { name: "integration.bootstrap.completed", feature: "bridge", success: false, code: "unavailable" };
  }
}

/** The code of a failed asset install: a closed set, never the message (which could carry a host name). */
function assetCode(code: string | undefined): string {
  switch (code) {
    case "network":
    case "rate_limited":
    case "http_error":
    case "release_not_found":
    case "asset_not_found":
      return "unavailable";
    case "timeout":
      return "timeout";
    case "disabled":
    case "unsupported_target":
      return "unsupported";
    case "busy":
    case "in_use":
      return "conflict";
    default:
      return "internal";
  }
}

/** The browser program (Camoufox) finished installing, or could not: only where an install ended counts, not progress. */
export function assetEvent(id: string, status: { state: string; progress?: unknown; offline?: boolean; error?: { code: string } }): WindowEvent | undefined {
  if (status.progress !== undefined || !/^[a-z0-9._-]{1,64}$/.test(id)) return undefined;
  // `ready` with an error is an update that did not work out beside a working version; offline it was only a check for one.
  const updateFailed = status.state === "ready" && status.offline !== true && status.error !== undefined;
  if (updateFailed && status.error?.code === "cancelled") return undefined;
  if (status.state === "ready" && !updateFailed) return { name: "integration.bootstrap.completed", feature: id, success: true };
  if (status.state === "failed" || updateFailed) return { name: "integration.bootstrap.completed", feature: id, success: false, code: assetCode(status.error?.code) };
  return undefined;
}

/** A part of the product went away while it ran: the gateway link or the workspace host. */
export function backgroundEvent(before: { link: Link["state"]; companion: CompanionState["state"] }, now: { link: Link["state"]; companion: CompanionState["state"] }): WindowEvent | undefined {
  if (before.companion !== "disconnected" && now.companion === "disconnected") {
    return { name: "background.completed", feature: "host.disconnected", success: false, code: "unavailable" };
  }
  if (before.link !== now.link && (now.link === "failed" || now.link === "reconnecting")) {
    return { name: "background.completed", feature: `gateway.${now.link}`, success: false, code: "unavailable" };
  }
  return undefined;
}

/** A support report as the gateway built it: the files to read first, and the zip that would be sent or saved. */
export interface BuiltReport {
  bundleId: string;
  sizeBytes: number;
  files: { name: string; text: string }[];
  zipBase64: string;
  reportsAvailable: boolean;
}

export function parseBuiltReport(v: unknown): BuiltReport | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const r = v as Record<string, unknown>;
  if (typeof r["bundleId"] !== "string" || typeof r["zipBase64"] !== "string" || typeof r["sizeBytes"] !== "number" || !Array.isArray(r["files"])) return undefined;
  const files: { name: string; text: string }[] = [];
  for (const f of r["files"]) {
    if (typeof f !== "object" || f === null) return undefined;
    const { name, text } = f as Record<string, unknown>;
    if (typeof name !== "string" || typeof text !== "string") return undefined;
    files.push({ name, text });
  }
  return { bundleId: r["bundleId"], sizeBytes: r["sizeBytes"], files, zipBase64: r["zipBase64"], reportsAvailable: r["reportsAvailable"] === true };
}

/** What the gateway accepts as a report's description. */
export const REPORT_DESCRIPTION_BYTES = 2000;

/** The longest start of `text` that is at most `max` bytes of UTF-8, cut between characters. */
export function clipUtf8(text: string, max: number): string {
  let bytes = 0;
  let end = 0;
  for (const c of text) {
    bytes += Buffer.byteLength(c, "utf8");
    if (bytes > max) break;
    end += c.length;
  }
  return text.slice(0, end);
}

/**
 * Holds what this window has to say while the telemetry question is open, so that the first install is counted when the
 * owner agrees. `release` sends it; after an agreement the gateway's answer to the changed setting calls the gate again.
 */
export function consentGate(o: { pending(): boolean; ask(): Promise<boolean>; enable(): PromiseLike<void>; release(): void }): () => Promise<void> {
  let asking = false;
  return async () => {
    if (asking) return;
    if (o.pending()) {
      asking = true;
      let agreed: boolean;
      try { agreed = await o.ask(); } finally { asking = false; }
      if (agreed) { await o.enable(); return; }
    }
    o.release();
  };
}

/** The review document: every file, in full, with its name above it. */
export function reviewText(report: BuiltReport): string {
  return report.files.map((f) => `=== ${f.name} ===\n${f.text}`).join("\n\n");
}

/** `codemcp-report-<first 8 of the id>.zip` */
export function reportFileName(bundleId: string): string {
  return `codemcp-report-${bundleId.replace(/[^a-z0-9]/gi, "").slice(0, 8)}.zip`;
}
