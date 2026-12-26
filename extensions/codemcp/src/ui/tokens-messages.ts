// What the token form sends back, decoded field by field. It carries names, scope ids and times only; no secret exists on the
// page. Meaning (a valid name, a future expiry) is checked by tokens-flow.ts and again by the gateway.
import type { TokenExpiry } from "./tokens-rules.js";
import { EXPIRY_PRESETS, NAME_MAX } from "./tokens-rules.js";
import { TOKEN_ID } from "./tokens.js";

export interface TokenSave {
  type: "token.save";
  /** Absent for a new token. */
  id?: string;
  name: string;
  scopes: string[];
  connections: string[];
  /** `null` keeps the current expiry (editing only). */
  expiry: TokenExpiry | null;
}

const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 8 && v.every((x) => typeof x === "string" && x.length <= 16);

function expiryOf(v: unknown): TokenExpiry | null | undefined {
  if (v === null) return null;
  if (typeof v !== "object" || v === undefined || Object.keys(v).length !== 1) return undefined;
  const preset: unknown = Reflect.get(v, "preset");
  const found = EXPIRY_PRESETS.find((p) => p === preset);
  if (found) return { preset: found };
  const at: unknown = Reflect.get(v, "atUnixMs");
  return typeof at === "number" && Number.isSafeInteger(at) && at > 0 ? { atUnixMs: at } : undefined;
}

export function decodeTokenSave(raw: object): TokenSave | undefined {
  if (!Object.keys(raw).every((k) => ["type", "id", "name", "scopes", "connections", "expiry"].includes(k))) return undefined;
  const id: unknown = Reflect.get(raw, "id");
  const name: unknown = Reflect.get(raw, "name");
  const scopes: unknown = Reflect.get(raw, "scopes");
  const connections: unknown = Reflect.get(raw, "connections");
  const expiry = expiryOf(Reflect.get(raw, "expiry"));
  if (id !== undefined && (typeof id !== "string" || !TOKEN_ID.test(id))) return undefined;
  if (typeof name !== "string" || name.length > NAME_MAX * 4 || !ids(scopes) || !ids(connections) || expiry === undefined) return undefined;
  return { type: "token.save", ...(id !== undefined ? { id } : {}), name, scopes, connections, expiry };
}
