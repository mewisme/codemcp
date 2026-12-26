// Managed bearer tokens as the gateway reports them (`tokens.*`), read strictly: a list is used only when every record has the
// expected shape. The secret of a new token is returned by `tokens.create` once and is not part of any of these types.
import { TOKEN_CONNECTIONS, TOKEN_SCOPES, type TokenConnection, type TokenScope } from "./tokens-rules.js";

export const TOKEN_STATUSES = ["active", "expiring", "expired", "revoked"] as const;
export type TokenStatus = (typeof TOKEN_STATUSES)[number];
export const TOKEN_ID = /^tkn_[0-9a-f]{16}$/;

export interface ManagedToken {
  id: string;
  name: string;
  scopes: TokenScope[];
  connections: TokenConnection[];
  createdAtUnixMs: number;
  expiresAtUnixMs: number;
  revokedAtUnixMs: number | null;
  lastUsedAtUnixMs: number | null;
  status: TokenStatus;
  effective: Record<TokenConnection, TokenScope[]>;
}

export interface TokenList {
  tokens: ManagedToken[];
  nowUnixMs: number;
  limits: Record<TokenConnection, TokenScope[]>;
  workspace: { active: boolean; denied: TokenScope[]; ask: TokenScope[] };
  localHttp: { enabled: boolean; auth: "bearer" | "none" };
  legacy: { accepted: boolean; lastUsedAtUnixMs: number | null };
  storageError: string | null;
}

const object = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const time = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const optTime = (v: unknown): number | null | undefined => (v === null || v === undefined ? null : time(v) ? v : undefined);
const subset = <T extends string>(all: readonly T[], v: unknown): T[] | undefined => (Array.isArray(v) && v.every((x) => (all as readonly unknown[]).includes(x)) ? all.filter((a) => v.includes(a)) : undefined);
const bySide = (v: unknown): Record<TokenConnection, TokenScope[]> | undefined => {
  const o = object(v);
  const local = subset(TOKEN_SCOPES, o?.["local"]);
  const remote = subset(TOKEN_SCOPES, o?.["remote"]);
  const named = subset(TOKEN_SCOPES, o?.["named"]);
  return local && remote && named ? { local, remote, named } : undefined;
};

export function parseToken(raw: unknown): ManagedToken | undefined {
  const o = object(raw);
  if (!o) return undefined;
  const id = o["id"];
  const name = o["name"];
  const status = TOKEN_STATUSES.find((s) => s === o["status"]);
  const scopes = subset(TOKEN_SCOPES, o["scopes"]);
  const connections = subset(TOKEN_CONNECTIONS, o["connections"]);
  const effective = bySide(o["effective"]);
  const created = o["createdAtUnixMs"];
  const expires = o["expiresAtUnixMs"];
  const revoked = optTime(o["revokedAtUnixMs"]);
  const used = optTime(o["lastUsedAtUnixMs"]);
  if (typeof id !== "string" || !TOKEN_ID.test(id) || typeof name !== "string" || !status || !scopes || !connections || !effective || !time(created) || !time(expires) || revoked === undefined || used === undefined) return undefined;
  return { id, name, scopes, connections, createdAtUnixMs: created, expiresAtUnixMs: expires, revokedAtUnixMs: revoked, lastUsedAtUnixMs: used, status, effective };
}

export function parseTokenList(raw: unknown): TokenList | undefined {
  const o = object(raw);
  const workspace = object(o?.["workspace"]);
  const local = object(o?.["localHttp"]);
  const legacy = object(o?.["legacy"]);
  const limits = bySide(o?.["limits"]);
  const list = o?.["tokens"];
  const now = o?.["nowUnixMs"];
  const denied = subset(TOKEN_SCOPES, workspace?.["denied"]);
  const ask = subset(TOKEN_SCOPES, workspace?.["ask"]);
  const used = optTime(legacy?.["lastUsedAtUnixMs"]);
  const auth = local?.["auth"];
  const storageError = o?.["storageError"];
  if (!o || !workspace || !local || !legacy || !limits || !Array.isArray(list) || !time(now) || !denied || !ask || used === undefined || (auth !== "bearer" && auth !== "none") || typeof legacy["accepted"] !== "boolean" || (storageError !== null && typeof storageError !== "string")) return undefined;
  const tokens: ManagedToken[] = [];
  for (const item of list) {
    const token = parseToken(item);
    if (!token) return undefined;
    tokens.push(token);
  }
  return { tokens, nowUnixMs: now, limits, workspace: { active: workspace["active"] === true, denied, ask }, localHttp: { enabled: local["enabled"] === true, auth }, legacy: { accepted: legacy["accepted"], lastUsedAtUnixMs: used }, storageError };
}

/** The `slug` of a gateway error message `"<slug>: <text>"`, or "" when it has none. */
export function tokenErrorSlug(e: unknown): string {
  const message = e instanceof Error ? e.message : "";
  return /^([a-z_]+):/.exec(message)?.[1] ?? "";
}
