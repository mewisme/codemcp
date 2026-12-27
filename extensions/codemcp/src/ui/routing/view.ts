// The routing editor's facts, taken from the model endpoint list. Free of `vscode`.
import { t } from "../../i18n.js";
import { WORKLOADS, WORKLOAD_LABEL, type EndpointsState, type ModelEffort, type RefStatus, type Workload } from "../model-api.js";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { routeKey, type EffortSupport, type RouteModel, type RouteRef } from "./draft.js";
import type { RoutingView } from "./types.js";

const clean = (s: string, max: number): string => sanitizeDiagnostic(s).slice(0, max);

const support = (e: ModelEffort): EffortSupport => (e.support === "levels" && e.levels.length > 0 ? { kind: "levels", levels: e.levels } : e.support === "unsupported" ? { kind: "none" } : { kind: "unknown" });

export function routeModels(s: EndpointsState): RouteModel[] {
  return s.endpoints.flatMap((e) => e.models.map((m): RouteModel => ({ endpoint: e.id, model: m.id, profile: clean(e.label !== "" ? e.label : e.id, 80), effort: support(m.effort) })));
}

const statusNote = (status: RefStatus["routeStatus"]): string | undefined =>
  status === "noKey" ? t("ui.routing.no_key") : status === "noAccess" ? t("ui.routing.no_access") : status === "disabled" ? t("ui.routing.disabled") : status === "noTools" ? t("ui.routing.no_tools") : undefined;

export function routingView(s: EndpointsState): RoutingView {
  const saved = {} as Record<Workload, RouteRef[]>;
  const notes: Record<string, string> = {};
  for (const w of WORKLOADS) {
    saved[w] = s.workloads[w].map((r) => ({ endpoint: r.endpoint, model: r.model, effort: r.effort }));
    for (const r of s.routing.workloads[w]) {
      const note = statusNote(r.routeStatus);
      if (note !== undefined) notes[routeKey(r)] = note;
    }
  }
  return { revision: s.routing.revision, max: s.routing.maxRefs, workloads: WORKLOADS.map((w) => ({ id: w, label: WORKLOAD_LABEL(w) })), saved, models: routeModels(s), notes };
}
