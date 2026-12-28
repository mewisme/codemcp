// Strict readers for what the gateway answers: every value is untrusted JSON until a reader here accepted it. Wrong types, unknown
// enum values and oversized strings are rejected (a `Bad` that `parseOr` turns into `undefined`), never coerced. Free of `vscode`.

export class Bad extends Error {}
export const bad = (what: string): never => { throw new Bad(what); };

export function record(v: unknown, what: string): object {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return bad(what);
  return v;
}
export const field = (o: object, k: string): unknown => Reflect.get(o, k);
export function str(v: unknown, max: number, what: string): string {
  if (typeof v !== "string" || v.length > max) return bad(what);
  return v;
}
/** A string that may be absent: the gateway says `null` or leaves it out when there is nothing. */
export function optStr(v: unknown, max: number, what: string): string {
  return v === undefined || v === null ? "" : str(v, max, what);
}
/** Text that is only shown, such as the message of a provider. A longer one is cut, never refused: its length must not hide the
 * facts around it. */
export function shownStr(v: unknown, max: number, what: string): string {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") return bad(what);
  const cut = v.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}
export function bool(v: unknown, what: string): boolean {
  if (typeof v !== "boolean") return bad(what);
  return v;
}
export function count(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return bad(what);
  return v;
}
export function time(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return bad(what);
  return v;
}
export function optTime(v: unknown, what: string): number | null {
  return v === undefined || v === null ? null : time(v, what);
}
export function list<T>(v: unknown, max: number, what: string, each: (x: unknown) => T): T[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max) return bad(what);
  return v.map(each);
}
export function oneOf<T extends string>(v: unknown, set: readonly T[], what: string): T {
  const found = set.find((s) => s === v);
  if (found === undefined) return bad(what);
  return found;
}

export function parseOr<T>(raw: unknown, f: (raw: unknown) => T): T | undefined {
  try { return f(raw); } catch (e) { if (e instanceof Bad) return undefined; throw e; }
}
