// The routing editor's two requests, done on current facts. The saved list is re-read before writing, only the edited kind of
// work is replaced, and the gateway refuses a write built on an older revision. Free of `vscode`.
import { ProtocolError } from "@codemcp/protocol";
import { t } from "../../i18n.js";
import { WORKLOADS, WORKLOAD_LABEL, faultText, parseEndpoints, type EndpointsState } from "../model-api.js";
import { shown } from "../oauth-consent.js";
import { refsToSave, routeKey, type RouteRef } from "./draft.js";
import type { RoutingWorkload } from "./types.js";
import { routeModels } from "./view.js";

export type RoutingGateway = (method: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
export interface RoutingSave { workload: RoutingWorkload; revision: number; refs: readonly RouteRef[] }
export interface SaveOutcome { outcome: "saved" | "conflict" | "failed"; text: string }

const reason = (e: unknown): string => shown(e instanceof Error ? e.message : t("common.the_request_failed"), 240);
const wire = (refs: readonly RouteRef[]) => refs.map((r) => ({ endpoint: r.endpoint, model: r.model, ...(r.effort !== null ? { effort: r.effort } : {}) }));

export async function readEndpoints(gateway: RoutingGateway): Promise<EndpointsState> {
  const s = parseEndpoints(await gateway("model.endpoint.list", {}));
  if (s === undefined) throw new Error(t("ui.model_api_flow.the_gateway_has_not_reported_the_model_endpoints"));
  if (s.fault !== null) throw new Error(faultText(s.fault));
  return s;
}

export async function saveRouting(gateway: RoutingGateway, req: RoutingSave): Promise<SaveOutcome> {
  const result = (outcome: SaveOutcome["outcome"], text: string): SaveOutcome => ({ outcome, text });
  const conflict = (): SaveOutcome => result("conflict", t("ui.routing.changed_elsewhere"));
  try {
    const s = await readEndpoints(gateway);
    if (s.routing.revision !== req.revision) return conflict();
    const refs = refsToSave(req.refs, routeModels(s), s.routing.maxRefs);
    // A pair the list no longer offers may stay only where it already is saved.
    const known = new Set(s.endpoints.map((e) => e.id));
    const listed = new Set(routeModels(s).map(routeKey));
    const kept = new Set(s.workloads[req.workload].map(routeKey));
    if (refs === undefined || refs.some((r) => !known.has(r.endpoint) || (!listed.has(routeKey(r)) && !kept.has(routeKey(r))))) return result("failed", t("ui.routing.review_the_models_first"));
    const workloads: Record<string, unknown> = {};
    for (const w of WORKLOADS) workloads[w] = wire(w === req.workload ? refs : s.workloads[w]);
    await gateway("model.routing.set", { workloads, revision: req.revision, ...(s.defaultEffort !== null ? { defaultEffort: s.defaultEffort } : {}) });
    return result("saved", t("ui.routing.saved", { work: WORKLOAD_LABEL(req.workload) }));
  } catch (e) {
    return e instanceof ProtocolError && e.code === "Conflict" ? conflict() : result("failed", t("ui.routing.not_saved", { detail: reason(e) }));
  }
}

/** Asks every profile for its models again (the catalog only, nothing of the routing is written); the text names those that could not. */
export async function syncModels(gateway: RoutingGateway): Promise<{ ok: boolean; text: string }> {
  try {
    const s = await readEndpoints(gateway);
    const failed: string[] = [];
    await Promise.all(s.endpoints.map(async (e) => {
      const ok = await gateway("model.endpoint.discover", { endpoint: e.id }).then((out) => out["ok"] === true, () => false);
      if (!ok) failed.push(shown(e.label !== "" ? e.label : e.id, 48));
    }));
    return failed.length === 0 ? { ok: true, text: t("ui.routing.synced") } : { ok: false, text: t("ui.routing.sync_failed_for", { profiles: failed.sort().join(", ") }) };
  } catch (e) {
    return { ok: false, text: reason(e) };
  }
}
