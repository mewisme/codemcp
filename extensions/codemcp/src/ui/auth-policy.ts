// The gateway's authentication policy (`auth.*`), decoded. One switch says whether callers need a credential and two independent
// ones say which kinds are accepted; each route supports a subset. The gateway enforces every rule again: nothing here grants
// anything. No `vscode` import, and no token, code or secret exists in this data.

export const AUTH_METHODS = ["oauth", "bearer"] as const;
export type AuthMethod = (typeof AUTH_METHODS)[number];
export const AUTH_ROUTES = ["local", "named", "quick", "oauth"] as const;
export type AuthRouteId = (typeof AUTH_ROUTES)[number];
export const ISSUE_KEYS = ["method_disabled", "oauth_not_running", "bearer_no_grant", "no_method"] as const;
export type AuthIssueKey = (typeof ISSUE_KEYS)[number];
export const BLOCKER_KEYS = ["method_required", "openai_tunnel_configured", "named_tunnel_configured", "quick_tunnel_configured", "oauth_enabled"] as const;
export type AuthBlockerKey = (typeof BLOCKER_KEYS)[number];
export const WARNING_KEYS = ["starts_quick_tunnel", "route_loses_all_methods", "issuer_changes"] as const;
export type AuthWarningKey = (typeof WARNING_KEYS)[number];

/** What the three switches say. */
export interface AuthChoice {
  requireAuth: boolean;
  oauth: boolean;
  bearer: boolean;
}

export interface AuthRoute {
  id: AuthRouteId;
  configured: boolean;
  /** Cloudflare Access: a separate check in front of the route. */
  layer: "access" | null;
  supported: AuthMethod[];
  effective: AuthMethod[];
  issues: { key: AuthIssueKey; method?: AuthMethod }[];
}

export interface AuthSnapshot {
  revision: number;
  requireAuth: boolean;
  methods: { oauth: boolean; bearer: boolean };
  routes: AuthRoute[];
  offBlockers: AuthBlockerKey[];
  storageError: string | null;
}

export interface AuthWarning {
  key: AuthWarningKey;
  route?: AuthRouteId;
  /** `issuer_changes`: how many authorized clients lose access. */
  grants?: number;
}

export interface AuthPreview {
  revision: number;
  after: AuthSnapshot;
  reduces: boolean;
  /** Live MCP sessions the change ends, by the credential they used. */
  sessions: { oauth: number; bearer: number; anonymous: number };
  blockers: AuthBlockerKey[];
  warnings: AuthWarning[];
}

export const choiceOf = (s: AuthSnapshot): AuthChoice => ({ requireAuth: s.requireAuth, oauth: s.methods.oauth, bearer: s.methods.bearer });

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : undefined);
const oneOf = <T extends string>(all: readonly T[], v: unknown): T | undefined => all.find((x) => x === v);
const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
/** Entries the reader does not know are left out, so a newer gateway cannot break the page. */
const list = <T>(v: unknown, read: (x: unknown) => T | undefined): T[] | undefined => (Array.isArray(v) && v.length <= 64 ? v.map(read).filter((x): x is T => x !== undefined) : undefined);
const method = (v: unknown): AuthMethod | undefined => oneOf(AUTH_METHODS, v);
const blocker = (v: unknown): AuthBlockerKey | undefined => oneOf(BLOCKER_KEYS, obj(v)?.["key"]);

function parseRoute(v: unknown): AuthRoute | undefined {
  const o = obj(v);
  const id = oneOf(AUTH_ROUTES, o?.["id"]);
  const supported = list(o?.["supported"], method);
  const effective = list(o?.["effective"], method);
  const issues = list(o?.["issues"], (x) => {
    const key = oneOf(ISSUE_KEYS, obj(x)?.["key"]);
    const m = method(obj(obj(x)?.["params"])?.["method"]);
    return key === undefined ? undefined : { key, ...(m !== undefined ? { method: m } : {}) };
  });
  if (!o || !id || typeof o["configured"] !== "boolean" || !supported || !effective || !issues) return undefined;
  return { id, configured: o["configured"], layer: o["layer"] === "access" ? "access" : null, supported, effective, issues };
}

/** Undefined when the answer is not the contract's: the page then says the policy is unavailable instead of guessing. */
export function parseAuthSnapshot(v: unknown): AuthSnapshot | undefined {
  const o = obj(v);
  const methods = obj(o?.["methods"]);
  const revision = count(o?.["revision"]);
  const routes = list(o?.["routes"], parseRoute);
  const offBlockers = list(o?.["offBlockers"], blocker);
  if (!o || !methods || revision === undefined || !routes || !offBlockers) return undefined;
  if (typeof o["requireAuth"] !== "boolean" || typeof methods["oauth"] !== "boolean" || typeof methods["bearer"] !== "boolean") return undefined;
  return {
    revision, requireAuth: o["requireAuth"], methods: { oauth: methods["oauth"], bearer: methods["bearer"] }, routes, offBlockers,
    storageError: typeof o["storageError"] === "string" ? o["storageError"] : null,
  };
}

export function parseAuthPreview(v: unknown): AuthPreview | undefined {
  const o = obj(v);
  const s = obj(o?.["sessions"]);
  const revision = count(o?.["revision"]);
  const after = parseAuthSnapshot(o?.["after"]);
  const oauth = count(s?.["oauth"]);
  const bearer = count(s?.["bearer"]);
  const anonymous = count(s?.["anonymous"]);
  // An unknown blocker must still block: the list is read strictly.
  const blockers = Array.isArray(o?.["blockers"]) ? o["blockers"].map(blocker) : undefined;
  const warnings = list(o?.["warnings"], (x) => {
    const key = oneOf(WARNING_KEYS, obj(x)?.["key"]);
    const route = oneOf(AUTH_ROUTES, obj(obj(x)?.["params"])?.["route"]);
    const grants = count(obj(obj(x)?.["params"])?.["grants"]);
    return key === undefined ? undefined : { key, ...(route !== undefined ? { route } : {}), ...(grants !== undefined ? { grants } : {}) };
  });
  if (!o || revision === undefined || !after || oauth === undefined || bearer === undefined || anonymous === undefined) return undefined;
  if (!blockers || blockers.some((b) => b === undefined) || !warnings || typeof o["reduces"] !== "boolean") return undefined;
  return { revision, after, reduces: o["reduces"], sessions: { oauth, bearer, anonymous }, blockers: blockers as AuthBlockerKey[], warnings };
}
