// The pure rules of managed bearer tokens, shared by the host (validation before a gateway call) and the Webview form (preview).
// The gateway enforces all of them again; nothing here grants anything. No imports, so the page bundle can use it.

export const TOKEN_SCOPES = ["read", "write", "execute", "network", "control"] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];
/** `remote` is the Quick Tunnel only; `named` (Cloudflare Named Tunnel) is its own grant that no token gets on its own. */
export const TOKEN_CONNECTIONS = ["local", "remote", "named"] as const;
export type TokenConnection = (typeof TOKEN_CONNECTIONS)[number];
export const EXPIRY_PRESETS = ["24h", "7d", "30d"] as const;
export type ExpiryPreset = (typeof EXPIRY_PRESETS)[number];
export type TokenExpiry = { preset: ExpiryPreset } | { atUnixMs: number };

export const NAME_MAX = 64;
export const MAX_LIFETIME_MS = 366 * 86_400_000;
export const PRESET_MS: Record<ExpiryPreset, number> = { "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000 };

export interface TokenLimits {
  /** Transport ceiling of each connection. */
  limits: Record<TokenConnection, readonly string[]>;
  /** Scopes the active workspace policy denies. */
  denied: readonly string[];
}

/** What a token with these scopes could do over one connection now. */
export function effectiveScopes(scopes: readonly string[], connection: TokenConnection, rules: TokenLimits): TokenScope[] {
  return TOKEN_SCOPES.filter((s) => scopes.includes(s) && rules.limits[connection].includes(s) && !rules.denied.includes(s));
}

export const expiryAt = (expiry: TokenExpiry, nowUnixMs: number): number => ("preset" in expiry ? nowUnixMs + PRESET_MS[expiry.preset] : expiry.atUnixMs);

export interface Expansion { scopes: TokenScope[]; connections: TokenConnection[]; laterExpiry?: number }

/** What an edit would add compared with the token as it is; undefined when it only keeps or reduces. */
export function expansionOf(
  current: { scopes: readonly string[]; connections: readonly string[]; expiresAtUnixMs: number },
  next: { scopes: readonly TokenScope[]; connections: readonly TokenConnection[]; expiry?: TokenExpiry | undefined },
  nowUnixMs: number,
): Expansion | undefined {
  const scopes = next.scopes.filter((s) => !current.scopes.includes(s));
  const connections = next.connections.filter((c) => !current.connections.includes(c));
  const at = next.expiry === undefined ? undefined : expiryAt(next.expiry, nowUnixMs);
  const laterExpiry = at !== undefined && at > current.expiresAtUnixMs ? at : undefined;
  return scopes.length === 0 && connections.length === 0 && laterExpiry === undefined ? undefined : { scopes, connections, ...(laterExpiry !== undefined ? { laterExpiry } : {}) };
}
