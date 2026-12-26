// What the authentication switches send back: three booleans and the revision the page drew. Consent is not one of them: the
// host asks for it itself.
import type { AuthChoice } from "./auth-policy.js";

export interface AuthSave extends AuthChoice {
  type: "auth.save";
  revision: number;
}

export function decodeAuthSave(raw: object): AuthSave | undefined {
  if (!Object.keys(raw).every((k) => ["type", "requireAuth", "oauth", "bearer", "revision"].includes(k))) return undefined;
  const requireAuth: unknown = Reflect.get(raw, "requireAuth");
  const oauth: unknown = Reflect.get(raw, "oauth");
  const bearer: unknown = Reflect.get(raw, "bearer");
  const revision: unknown = Reflect.get(raw, "revision");
  if (typeof requireAuth !== "boolean" || typeof oauth !== "boolean" || typeof bearer !== "boolean") return undefined;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return undefined;
  return { type: "auth.save", requireAuth, oauth, bearer, revision };
}
