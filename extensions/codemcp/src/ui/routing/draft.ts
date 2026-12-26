// The rules of the routing editor: the ordered models of one kind of work, what effort each may carry, and what is sent on
// save. Pure and free of `vscode`, the DOM and the translations, so the page and the extension host apply the same rules.

export interface RouteRef { endpoint: string; model: string; effort: string | null }
/** What is verified about the effort of a model: nothing, that it takes none, or the levels it takes. */
export type EffortSupport = { kind: "unknown" } | { kind: "none" } | { kind: "levels"; levels: readonly string[] };
export interface RouteModel { endpoint: string; model: string; profile: string; effort: EffortSupport }

/**
 * Why a chosen effort needs a look: `notOffered` is not one of the model's levels and must be changed before saving,
 * `unverified` is kept as saved although nothing is known about the model, `unsupported` is dropped on save.
 */
export type EffortFlag = "notOffered" | "unverified" | "unsupported";

export const routeKey = (r: { endpoint: string; model: string }): string => `${r.endpoint}\n${r.model}`;

export const sameRefs = (a: readonly RouteRef[], b: readonly RouteRef[]): boolean =>
  a.length === b.length && a.every((r, i) => r.endpoint === b[i]!.endpoint && r.model === b[i]!.model && r.effort === b[i]!.effort);

/** Appends a model on Auto; a pair already chosen, or a full list, is left as it is. */
export function addRef(refs: readonly RouteRef[], m: { endpoint: string; model: string }, max: number): readonly RouteRef[] {
  if (refs.length >= max || refs.some((r) => routeKey(r) === routeKey(m))) return refs;
  return [...refs, { endpoint: m.endpoint, model: m.model, effort: null }];
}

export const removeRef = (refs: readonly RouteRef[], index: number): readonly RouteRef[] => refs.filter((_, i) => i !== index);

export function moveRef(refs: readonly RouteRef[], index: number, delta: -1 | 1): readonly RouteRef[] {
  const to = index + delta;
  if (index < 0 || index >= refs.length || to < 0 || to >= refs.length) return refs;
  const out = [...refs];
  [out[index], out[to]] = [out[to]!, out[index]!];
  return out;
}

export const setRefEffort = (refs: readonly RouteRef[], index: number, effort: string | null): readonly RouteRef[] =>
  refs.map((r, i) => (i === index ? { ...r, effort } : r));

export function effortFlag(effort: string | null, support: EffortSupport): EffortFlag | undefined {
  if (effort === null) return undefined;
  if (support.kind === "unknown") return "unverified";
  if (support.kind === "none") return "unsupported";
  return support.levels.includes(effort) ? undefined : "notOffered";
}

/** What the effort list offers: Auto (`null`), the verified levels, and the saved value while it is still chosen. */
export function effortOptions(effort: string | null, support: EffortSupport): (string | null)[] {
  const levels = support.kind === "levels" ? support.levels : [];
  return [null, ...levels, ...(effort !== null && !levels.includes(effort) ? [effort] : [])];
}

export const supportFor = (supports: ReadonlyMap<string, EffortSupport>, r: RouteRef): EffortSupport => supports.get(routeKey(r)) ?? { kind: "unknown" };

/**
 * The list as it may be saved: unique pairs, at most `max`, no effort for a model that takes none. `undefined` when it
 * cannot be saved as it is (a level the model does not take, a duplicate, or too many).
 */
export function refsToSave(refs: readonly RouteRef[], models: readonly RouteModel[], max: number): RouteRef[] | undefined {
  if (refs.length > max || new Set(refs.map(routeKey)).size !== refs.length) return undefined;
  const supports = new Map(models.map((m) => [routeKey(m), m.effort]));
  const out: RouteRef[] = [];
  for (const r of refs) {
    const flag = effortFlag(r.effort, supportFor(supports, r));
    if (flag === "notOffered") return undefined;
    out.push({ endpoint: r.endpoint, model: r.model, effort: flag === "unsupported" ? null : r.effort });
  }
  return out;
}

/** An unsaved list and the saved one it started from: stale once the saved list is no longer that one. */
export interface Draft { base: readonly RouteRef[]; refs: readonly RouteRef[] }
export type Drafts = Readonly<Partial<Record<string, Draft>>>;

/** The list on screen: the unsaved one, or else the saved one. */
export const shownRefs = (drafts: Drafts, workload: string, saved: readonly RouteRef[]): readonly RouteRef[] => drafts[workload]?.refs ?? saved;

/** Keeps `next` as the unsaved list of one kind of work; going back to the saved list leaves nothing unsaved. */
export function editDraft(drafts: Drafts, workload: string, saved: readonly RouteRef[], next: readonly RouteRef[]): Drafts {
  const { [workload]: current, ...rest } = drafts;
  if (sameRefs(next, saved)) return rest;
  return { ...rest, [workload]: { base: current !== undefined && !sameRefs(current.refs, saved) ? current.base : saved, refs: next } };
}

/** Cancel: the saved list is shown again. The other kinds of work keep their edits. */
export function dropDraft(drafts: Drafts, workload: string): Drafts {
  return Object.fromEntries(Object.entries(drafts).filter(([key]) => key !== workload));
}

export function searchModels(models: readonly RouteModel[], query: string): RouteModel[] {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w !== "");
  return words.length === 0 ? [...models] : models.filter((m) => { const hay = `${m.model} ${m.profile} ${m.endpoint}`.toLowerCase(); return words.every((w) => hay.includes(w)); });
}
