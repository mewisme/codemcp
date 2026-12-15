// The facts of the Browser hub (profiles, sessions, limits) exactly as the gateway's owner methods report them (`profiles.list`,
// `browser.sessions`), read strictly: a row that is not what was promised is dropped, never guessed. Nothing here holds a path, a
// cookie, a page address or page content; every text is bounded. Free of `vscode`, so the rules are testable.
import { createHash } from "node:crypto";
import type { BrowserStatus } from "./models.js";
import type { AssetFact } from "../workspace/runtimes-facts.js";

export const PROFILE_KINDS = ["managed-agent", "tool-persisted", "tool-private"] as const;
export type ProfileKind = (typeof PROFILE_KINDS)[number];
export const isProfileKind = (v: unknown): v is ProfileKind => typeof v === "string" && (PROFILE_KINDS as readonly string[]).includes(v);

/** `pt_` plus the id of a tool profile, `pm_` of a managed agent's; the page never builds one, it only echoes what the gateway listed. */
export const PROFILE_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const TAB_ID = /^[A-Za-z0-9_-]{1,32}$/;

export interface ProfileRow {
  profileId: string;
  kind: ProfileKind;
  label: string;
  /** The mode the profile starts in: without a window (true) or with one. */
  headless: boolean;
  allowModeOverride: boolean;
  createdMs: number;
  /** The callers that may open this profile with the browser tools (tool profiles only). */
  grants: string[];
  /** Sessions running on it now. */
  liveSessions: string[];
  /** Whether some window has the profile open (its single owner). */
  open: boolean;
}

export interface SessionRow {
  sessionId: string;
  backend: string;
  owner: string;
  provider: string | null;
  workspace: string;
  activeTabId: string;
  tabIds: string[];
  profileId: string | null;
  profileKind: ProfileKind | null;
  /** True: no window. False: a window. Null: the engine has no such choice (a legacy backend). */
  headless: boolean | null;
  createdMs: number;
  lastUsedMs: number;
  status: string;
  /** Live views of this session now. */
  viewers: number;
  /** A person holds exclusive control of it now (the agent is refused meanwhile). */
  controlled: boolean;
}

export interface BrowserLimits { maxSessions: number; maxPerOwner: number; maxTabs: number }

export interface BrowserHub {
  profiles: ProfileRow[];
  sessions: SessionRow[];
  limits: BrowserLimits | undefined;
  /** What `browser.status` reported: the chosen backend and the state of each engine. */
  status: BrowserStatus | undefined;
  /** The Camoufox program as this half's Asset Manager reports it (undefined when it could not be read). */
  camoufox: AssetFact | undefined;
}

const MAX_ROWS = 200;
const MAX_TABS_LISTED = 32;
const obj = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const text = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.length <= max ? v : undefined);
const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);
const strings = (v: unknown, max: number, each: number): string[] | undefined => {
  if (!Array.isArray(v) || v.length > max) return undefined;
  const out: string[] = [];
  for (const x of v) { const s = text(x, each); if (s === undefined) return undefined; out.push(s); }
  return out;
};

export function parseProfile(v: unknown): ProfileRow | undefined {
  const o = obj(v);
  if (!o) return undefined;
  const profileId = text(o["profileId"], 64);
  const kind = o["kind"];
  const label = text(o["label"], 200);
  const grants = strings(o["grants"] ?? [], 100, 120);
  const live = strings(o["liveSessions"] ?? [], 100, 64);
  if (profileId === undefined || !PROFILE_ID.test(profileId) || !isProfileKind(kind) || label === undefined || grants === undefined || live === undefined || typeof o["headless"] !== "boolean") return undefined;
  return { profileId, kind, label, headless: o["headless"], allowModeOverride: o["allowModeOverride"] === true, createdMs: count(o["createdMs"]) ?? 0, grants, liveSessions: live, open: o["open"] === true };
}

export function parseSession(v: unknown): SessionRow | undefined {
  const o = obj(v);
  if (!o) return undefined;
  const sessionId = text(o["sessionId"], 64);
  const activeTabId = text(o["activeTabId"], 32);
  const tabIds = strings(o["tabIds"] ?? [], MAX_TABS_LISTED, 32);
  const backend = text(o["backend"], 32);
  const owner = text(o["owner"], 200);
  if (sessionId === undefined || !SESSION_ID.test(sessionId) || activeTabId === undefined || tabIds === undefined || backend === undefined || owner === undefined) return undefined;
  const kind = o["profileKind"];
  const profileId = text(o["profileId"], 64);
  return {
    sessionId, backend, owner, activeTabId, tabIds,
    provider: text(o["provider"], 64) ?? null,
    workspace: text(o["workspace"], 300) ?? "",
    profileId: profileId !== undefined && PROFILE_ID.test(profileId) ? profileId : null,
    profileKind: isProfileKind(kind) ? kind : null,
    headless: typeof o["headless"] === "boolean" ? o["headless"] : null,
    createdMs: count(o["createdMs"]) ?? 0,
    lastUsedMs: count(o["lastUsedMs"]) ?? 0,
    status: text(o["status"], 32) ?? "ready",
    viewers: count(o["viewers"]) ?? 0,
    controlled: o["controlled"] === true,
  };
}

/** The two owner answers as one value; `undefined` when `profiles.list` was not an object with a list (the page then says so). */
export function parseHub(profiles: unknown, sessions: unknown, status: BrowserStatus | undefined, camoufox: AssetFact | undefined): BrowserHub | undefined {
  const p = obj(profiles)?.["profiles"];
  const s = obj(sessions);
  const list = s?.["sessions"];
  if (!Array.isArray(p) || !Array.isArray(list)) return undefined;
  const l = obj(s?.["limits"]);
  const maxSessions = count(l?.["maxSessions"]);
  const maxPerOwner = count(l?.["maxPerOwner"]);
  const maxTabs = count(l?.["maxTabs"]);
  return {
    profiles: p.slice(0, MAX_ROWS).flatMap((x) => { const r = parseProfile(x); return r ? [r] : []; }),
    sessions: list.slice(0, MAX_ROWS).flatMap((x) => { const r = parseSession(x); return r ? [r] : []; }),
    limits: maxSessions !== undefined && maxPerOwner !== undefined && maxTabs !== undefined ? { maxSessions, maxPerOwner, maxTabs } : undefined,
    status,
    camoufox,
  };
}

/** The Camoufox sessions a person may watch or control: the engine is the only one with a live view. */
export const isCamoufoxSession = (s: SessionRow): boolean => s.backend === "camoufox";

/** The profiles the browser tools may use: tool profiles only. A managed agent's profile is never offered to a tool. */
export const toolProfiles = (hub: BrowserHub): ProfileRow[] => hub.profiles.filter((p) => p.kind === "tool-persisted");

/** The id a page button carries for a caller that has access to a profile: callers are free text, buttons carry only plain identifiers. */
export const grantRef = (principal: string): string => createHash("sha256").update(principal).digest("hex").slice(0, 16);
