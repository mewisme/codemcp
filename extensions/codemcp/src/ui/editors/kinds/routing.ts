// The routing editor: one document per kind of work, all writing the one routing policy. The revision covers the whole
// policy, so a save of any other kind of work makes this draft stale; only this kind of work is ever replaced. Free of `vscode`.
import { t } from "../../../i18n.js";
import { ENDPOINT_ID, MAX_WORKLOAD_MODELS, WORKLOADS, WORKLOAD_LABEL, type Workload } from "../../model-api.js";
import { refsToSave, routeKey, sameRefs, type RouteRef } from "../../routing/draft.js";
import { readEndpoints, saveRouting, syncModels, type RoutingGateway } from "../../routing/host.js";
import type { RoutingData, RoutingDraft } from "../../routing/types.js";
import { routingView } from "../../routing/view.js";
import type { EditorAdapter, Loaded } from "../adapter.js";
import type { ReviewRow } from "../protocol.js";

export interface RoutingAdapterDeps {
  gateway: RoutingGateway;
  /** The pages that show the policy or the model lists read them again. */
  refresh?(): Promise<unknown>;
}

const isWorkload = (v: unknown): v is Workload => (WORKLOADS as readonly unknown[]).includes(v);
const only = (o: object, keys: string[]): boolean => Object.keys(o).every((k) => keys.includes(k));
const text = (v: unknown, max: number): v is string => typeof v === "string" && v !== "" && v.length <= max && ![...v].some((c) => (c.codePointAt(0) ?? 0) < 32);

function ref(v: unknown): RouteRef | undefined {
  if (typeof v !== "object" || v === null || !only(v, ["endpoint", "model", "effort"])) return undefined;
  const endpoint: unknown = Reflect.get(v, "endpoint");
  const model: unknown = Reflect.get(v, "model");
  const effort: unknown = Reflect.get(v, "effort");
  if (typeof endpoint !== "string" || !ENDPOINT_ID.test(endpoint) || !text(model, 256)) return undefined;
  if (effort !== null && !text(effort, 32)) return undefined;
  return { endpoint, model, effort };
}

const dataOf = (loaded: Loaded<RoutingDraft>): RoutingData => loaded.data as RoutingData;

/** A list in words, one model per line, saying which models can no longer be chosen. */
function listing(refs: readonly RouteRef[], data: RoutingData): string {
  if (refs.length === 0) return t("ui.routing.automatic_choice");
  const models = new Map(data.models.map((m) => [routeKey(m), m]));
  return refs.map((r, i) => {
    const listed = models.get(routeKey(r));
    const line = `${i + 1}. ${r.model} · ${listed?.profile ?? r.endpoint} · ${r.effort ?? t("ui.routing.auto")}`;
    return listed === undefined ? `${line} · ${t("ui.routing.not_listed")}` : line;
  }).join("\n");
}

export function createRoutingAdapter(deps: RoutingAdapterDeps): EditorAdapter<RoutingDraft> {
  let syncing = false;
  const refresh = async (): Promise<void> => { await deps.refresh?.()?.catch(() => undefined); };
  return {
    kind: "routing",
    home: { route: "subagent", tab: "routing" },
    identity: (target) => target.scope ?? "",
    // Every workload writes the same policy.
    resourceKey: () => "routing:policy",

    async load(target) {
      const workload = target.scope;
      if (!isWorkload(workload)) return { gone: t("ui.routing.unknown_work") };
      const view = routingView(await readEndpoints(deps.gateway));
      const saved = view.saved[workload];
      const label = WORKLOAD_LABEL(workload);
      const data: RoutingData = { workload, label, max: view.max, saved, models: view.models, notes: view.notes };
      return { draft: { refs: saved }, revision: String(view.revision), data, title: t("ui.routing.editor_title", { work: label }), crumb: t("ui.routing.crumb") };
    },

    decode(raw) {
      if (typeof raw !== "object" || raw === null || !only(raw, ["refs"])) return undefined;
      const list: unknown = Reflect.get(raw, "refs");
      if (!Array.isArray(list) || list.length > MAX_WORKLOAD_MODELS) return undefined;
      const refs = list.map(ref);
      return refs.every((r) => r !== undefined) ? { refs } : undefined;
    },

    describe(draft, loaded) {
      const data = dataOf(loaded);
      const supports = new Map(data.models.map((m) => [routeKey(m), m.effort]));
      const kept = new Set(data.saved.map(routeKey));
      const unknown = draft.refs.some((r) => !supports.has(routeKey(r)) && !kept.has(routeKey(r)));
      // A level the model does not offer, a duplicate or too many.
      const unsavable = refsToSave(draft.refs, data.models, data.max) === undefined;
      const invalid = unsavable || unknown;
      const error = unknown ? t("ui.routing.remove_unavailable_models") : unsavable ? t("ui.routing.review_the_models_first") : undefined;
      return {
        primary: t("ui.routing.save"),
        disabled: invalid || sameRefs(draft.refs, data.saved),
        footnote: t("ui.routing.only_this_work", { work: data.label }),
        ...(error !== undefined ? { errors: { refs: error } } : {}),
      };
    },

    compare(current, mine) {
      const data = dataOf(current);
      const rows: ReviewRow[] = [{ label: data.label, current: listing(current.draft.refs, data), proposed: listing(mine.refs, data), changed: !sameRefs(current.draft.refs, mine.refs) }];
      return rows;
    },

    async submit({ loaded, draft }) {
      const result = await saveRouting(deps.gateway, { workload: dataOf(loaded).workload, revision: Number(loaded.revision), refs: draft.refs });
      if (result.outcome === "saved") {
        await refresh();
        return { type: "done", focus: { route: "subagent", tab: "routing" } };
      }
      // A conflict here landed between the read and the write: saving again shows the comparison.
      return { type: "errors", banner: { tone: result.outcome === "conflict" ? "warn" : "error", title: result.text } };
    },

    async action(id) {
      if (id !== "sync" || syncing) return undefined;
      syncing = true;
      try {
        const result = await syncModels(deps.gateway);
        await refresh();
        return { reload: true, banner: { tone: result.ok ? "ok" : "warn", title: result.text } };
      } finally { syncing = false; }
    },
  };
}
