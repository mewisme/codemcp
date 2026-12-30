// What each release tells the user after an update. One file per version in `releases/`, bundled into the extension; its text is
// written in every shipped language, and an action is one of a closed set of types (`parseRelease` rejects anything else, and
// `test/releases.test.ts` runs it over every file).
import r050 from "../releases/0.5.0.json";
import r060 from "../releases/0.6.0.json";
import r061 from "../releases/0.6.1.json";

export interface Localized { en: string; vi: string }
export const CONNECTIONS = ["openai-tunnel", "cloudflare", "local-http"] as const;
export type Connection = (typeof CONNECTIONS)[number];

interface ActionBase { id: string; title: Localized; when?: { connection: Connection[] } }
export type ReleaseAction = ActionBase & (
  | { type: "openSetting"; params: { setting: string } }
  | { type: "openRoute"; params: { route: string } }
  | { type: "openDoc"; params: { path: string } }
  | { type: "note" }
);
export interface Release { version: string; highlights: Localized[]; actions: ReleaseAction[] }

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number)) as [number[], number[]];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

function fail(why: string): never {
  throw new Error(`release data: ${why}`);
}
function record(v: unknown, what: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(`${what} must be an object`);
  for (const k of Object.keys(v)) if (!keys.includes(k)) fail(`${what} has an unknown field ${k}`);
  return v as Record<string, unknown>;
}
function str(v: unknown, what: string, pattern?: RegExp): string {
  if (typeof v !== "string" || v.trim() === "" || (pattern && !pattern.test(v))) fail(`${what} is missing or malformed`);
  return v;
}
function list(v: unknown, what: string): unknown[] {
  if (!Array.isArray(v)) fail(`${what} must be a list`);
  return v;
}
function localized(v: unknown, what: string): Localized {
  const o = record(v, what, ["en", "vi"]);
  return { en: str(o["en"], `${what}.en`), vi: str(o["vi"], `${what}.vi`) };
}

function action(v: unknown): ReleaseAction {
  const o = record(v, "action", ["id", "type", "params", "title", "when"]);
  const id = str(o["id"], "action id", /^[a-z0-9-]{1,40}$/);
  const base: ActionBase = { id, title: localized(o["title"], `action ${id} title`) };
  if (o["when"] !== undefined) {
    const connection = list(record(o["when"], "when", ["connection"])["connection"], "when.connection").map((c) => CONNECTIONS.find((x) => x === c) ?? fail(`unknown connection in action ${id}`));
    base.when = { connection };
  }
  const params = (keys: readonly string[]): Record<string, unknown> => record(o["params"] ?? {}, `action ${id} params`, keys);
  switch (o["type"]) {
    case "openSetting": return { ...base, type: "openSetting", params: { setting: str(params(["setting"])["setting"], "setting", /^codemcp\.[A-Za-z0-9.]+$/) } };
    case "openRoute": return { ...base, type: "openRoute", params: { route: str(params(["route"])["route"], "route", /^[a-z.]+$/) } };
    case "openDoc": return { ...base, type: "openDoc", params: { path: str(params(["path"])["path"], "path", /^docs\/[a-z0-9/-]+\.md$/) } };
    case "note": params([]); return { ...base, type: "note" };
    default: return fail(`unknown action type in ${id}`);
  }
}

export function parseRelease(v: unknown): Release {
  const o = record(v, "release", ["version", "highlights", "actions"]);
  const release: Release = {
    version: str(o["version"], "version", VERSION),
    highlights: list(o["highlights"], "highlights").map((h) => localized(h, "highlight")),
    actions: list(o["actions"], "actions").map(action),
  };
  if (release.highlights.length === 0) fail("a release needs at least one highlight");
  if (new Set(release.actions.map((a) => a.id)).size !== release.actions.length) fail("action ids must be unique");
  return release;
}

/** Every release with notes, oldest first. */
export const RELEASES: readonly Release[] = [r050, r060, r061].map(parseRelease).sort((a, b) => compareVersions(a.version, b.version));
