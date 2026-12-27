// Where on a Control Center page the object an editor just saved is listed. The editor names the object by its own id; the
// row id belongs to the page that lists it. Undefined until the page's facts hold the object.
import { providersOf } from "../profile-flow.js";
import type { Route } from "./actions.js";
import type { ViewState } from "./pages.js";
import type { UiState } from "../models.js";
import { modelWire } from "./wire-ids.js";

export interface SavedObject { route: Route; tab?: string; id: string }
/** `row` is the listed row's id (`data-id` on the page); `view` is what has to be open for it to be listed. */
export interface SavedRow { row: string; view?: Partial<ViewState> }

export function savedRow(saved: SavedObject, st: UiState, view: ViewState): SavedRow | undefined {
  const { route, tab, id } = saved;
  if (route === "capabilities") return st.capSnapshot?.servers.some((s) => s.alias === id) ? { row: `server.${id}` } : undefined;
  if (route === "authentication") {
    if (tab === "tokens") return st.tokens?.tokens.some((x) => x.id === id) ? { row: `token.${id}`, view: { authTab: "tokens", tokens: { ...view.tokens, saved: { id } } } } : undefined;
    if (tab === "ids") return st.oauthClients?.clients.some((c) => c.clientId === id) ? { row: `client.${id}`, view: { authTab: "ids" } } : undefined;
    return undefined;
  }
  if (route === "backends") {
    const s = st.endpoints;
    if (!s) return undefined;
    // The profile editor opened from a backend returns to that backend's list, which names profiles the same way.
    if (tab?.startsWith("from:") === true) return s.endpoints.some((e) => e.id === id) ? { row: `profile.${id}` } : undefined;
    if (tab?.startsWith("templates") === true) return providersOf(s).some((p) => p.id === id && !p.builtIn) ? { row: `provider.${id}` } : undefined;
    const open = (endpoint: string): Partial<ViewState> => ({ backendsTab: "endpoints", endpointsView: { ...(view.endpointsView?.from !== undefined ? { from: view.endpointsView.from } : {}), id: endpoint } });
    if (s.endpoints.some((e) => e.id === id)) return { row: `profile.${id}`, view: open(id) };
    for (const e of s.endpoints) {
      const model = e.models.find((m) => modelWire(e.id, m.id) === id);
      if (model) return { row: `model.${model.id}`, view: open(e.id) };
    }
    return undefined;
  }
  return { row: id };
}
