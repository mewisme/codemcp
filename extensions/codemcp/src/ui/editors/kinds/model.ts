// The model metadata editor: what is known about one model of one profile. Only what the gateway keeps for a model (context
// window, answer limit, tools, images, thinking, effort levels) is offered. "Not stated" is not "not supported": nothing is sent
// for it, so what the provider reports stays. No vscode import.
import { t } from "../../../i18n.js";
import { faultText, validateModelId, validateWholeNumber, type Endpoint, type EndpointModel, type ModelEffort, type StoredModel } from "../../model-api.js";
import { freshEndpoint, putEndpoint, wireEndpoint } from "../../model-api-flow.js";
import { endpointKey, withResource } from "../../resource-lock.js";
import type { UiState } from "../../models.js";
import { shown } from "../../oauth-consent.js";
import { modelWire } from "../../presentation/wire-ids.js";
import type { EditorAdapter, LoadResult } from "../adapter.js";
import type { EditorTarget } from "../protocol.js";

export type Tri = "unknown" | "yes" | "no";
export type EffortChoice = "auto" | "none" | "levels";

export interface ModelDraft {
  id: string;
  contextWindow: string;
  maxOutput: string;
  tools: Tri;
  images: Tri;
  thinking: Tri;
  effort: EffortChoice;
  /** Comma separated; only read when `effort` is `levels`. */
  levels: string;
}

export interface ModelView {
  /** The id of an existing model cannot change. */
  editing: boolean;
  source: EndpointModel["source"] | "new";
  /** What is known about effort now, and who said it. */
  effort: ModelEffort;
}

export interface ModelAdapterDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<unknown>;
  /** Fetches the endpoint list again. */
  refresh(): Promise<void>;
  state(): UiState;
  /** Calls `listener` when the endpoint list changed. */
  watch?(listener: () => void): { dispose(): void };
}

const MIN_WINDOW = 1000;
const MAX_TOKENS = 100_000_000;
/** The gateway keeps at most this many levels of at most this length. */
const MAX_LEVELS = 8;
const MAX_LEVEL = 32;
const TRI: readonly string[] = ["unknown", "yes", "no"];
const EFFORT: readonly string[] = ["auto", "none", "levels"];
const KEYS = ["id", "contextWindow", "maxOutput", "tools", "images", "thinking", "effort", "levels"] as const;
/** Shapes of well known API keys: a key pasted into a field must not be kept as a draft. */
const SECRET = /(?:^|[\s,])(?:sk-[A-Za-z0-9_-]{16,}|gh[opsu]_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{30,}|Bearer\s+\S{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.)/;

const blank: ModelDraft = { id: "", contextWindow: "", maxOutput: "", tools: "unknown", images: "unknown", thinking: "unknown", effort: "auto", levels: "" };

const tri = (v: boolean | null): Tri => (v === null ? "unknown" : v ? "yes" : "no");
const levelsOf = (raw: string): string[] => [...new Set(raw.split(",").map((x) => x.trim()).filter((x) => x !== ""))];

/** Only an override the owner made is a stated effort; what the provider said stays the provider's (`auto`). */
function draftOf(m: EndpointModel): ModelDraft {
  const stated = m.effort.from === "override";
  return {
    id: m.id,
    contextWindow: m.contextWindow === null ? "" : String(m.contextWindow),
    maxOutput: m.maxOutput === null ? "" : String(m.maxOutput),
    tools: tri(m.capabilities.tools),
    images: tri(m.capabilities.images),
    thinking: tri(m.capabilities.thinking),
    effort: !stated ? "auto" : m.effort.support === "unsupported" ? "none" : "levels",
    levels: stated ? m.effort.levels.join(", ") : "",
  };
}

/** The model as `model.endpoint.upsert` takes it: what is `stored` with only what the draft changed from `shown` stated or
 * taken back, so the rest keeps following the provider. */
function wireDraft(id: string, d: ModelDraft, shown: ModelDraft, stored: StoredModel | undefined): StoredModel {
  const facts: Record<string, unknown> = { ...stored };
  const capabilities: Record<string, unknown> = { ...stored?.capabilities };
  const state = (to: Record<string, unknown>, name: string, value: unknown): void => { if (value === undefined) delete to[name]; else to[name] = value; };
  for (const k of ["contextWindow", "maxOutput"] as const) if (d[k] !== shown[k]) state(facts, k, d[k].trim() === "" ? undefined : Number(d[k].trim()));
  for (const k of ["tools", "images", "thinking"] as const) if (d[k] !== shown[k]) state(capabilities, k, d[k] === "unknown" ? undefined : d[k] === "yes");
  if (d.effort !== shown.effort || d.levels !== shown.levels) state(capabilities, "effortLevels", d.effort === "auto" ? undefined : d.effort === "none" ? [] : levelsOf(d.levels));
  return { ...facts, id, capabilities };
}

/** What of a model a save would write over, and which profile it is of: another model or the profile being edited does not
 * touch it, a profile removed and added again does. `m` is absent for a model being added. */
const revisionOf = (e: Endpoint, m: EndpointModel | undefined): string =>
  JSON.stringify(m ? [e.creationId, m.source, m.contextWindow, m.maxOutput, m.capabilities, m.effort] : [e.creationId]);

export function createModelAdapter(deps: ModelAdapterDeps): EditorAdapter<ModelDraft> {
  const endpointOf = (target: EditorTarget): Endpoint | undefined => deps.state().endpoints?.endpoints.find((e) => e.id === target.scope);

  return {
    kind: "model",
    home: { route: "subagent", tab: "models" },
    ...(deps.watch ? { watch: deps.watch } : {}),
    identity: (target) => `${target.scope ?? ""}/${target.id ?? ""}`,
    // The whole profile is written, so nothing else of this endpoint is written at the same time.
    resourceKey: (target) => endpointKey(target.scope ?? ""),

    async load(target): Promise<LoadResult<ModelDraft>> {
      await deps.refresh();
      const state = deps.state().endpoints;
      if (!state) throw new Error(t("ui.model_api_flow.the_gateway_has_not_reported_the_model_endpoints"));
      if (state.fault !== null) throw new Error(faultText(state.fault));
      const e = endpointOf(target);
      if (!e) return { gone: t("ui.model_api_flow.that_endpoint_no_longer_exists") };
      const m = target.id === undefined ? undefined : e.models.find((x) => x.id === target.id);
      if (target.id !== undefined && !m) {
        // Models the provider lists live in the gateway's memory: a missing one is deleted only when every list is current.
        if (e.accounts.some((a) => a.discovery.state !== "fresh")) throw new Error(t("ui.model_editor.that_model_is_not_listed_right_now"));
        return { gone: t("ui.model_editor.that_model_no_longer_exists") };
      }
      const data: ModelView = { editing: m !== undefined, source: m?.source ?? "new", effort: m?.effort ?? { support: "unknown", levels: [], from: null } };
      return {
        draft: m ? draftOf(m) : { ...blank },
        revision: revisionOf(e, m),
        data,
        title: m ? shown(m.id, 120) : t("ui.model_editor.add_a_model"),
        crumb: t("ui.model_editor.crumb", { profile: shown(e.label !== "" ? e.label : e.id, 60) }),
      };
    },

    decode(raw): ModelDraft | undefined {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
      if (Object.keys(raw).length !== KEYS.length) return undefined;
      const out: Record<string, string> = {};
      for (const k of KEYS) {
        const v: unknown = Reflect.get(raw, k);
        if (typeof v !== "string" || v.length > 512 || SECRET.test(v)) return undefined;
        out[k] = v;
      }
      if (!TRI.includes(out["tools"]!) || !TRI.includes(out["images"]!) || !TRI.includes(out["thinking"]!) || !EFFORT.includes(out["effort"]!)) return undefined;
      return out as unknown as ModelDraft;
    },

    describe(draft, loaded) {
      const editing = (loaded.data as ModelView).editing;
      const errors: Record<string, string> = {};
      // A value the provider reported is left alone, whatever its size; only what was typed is checked.
      const check = (k: "contextWindow" | "maxOutput", min: number): void => {
        if (draft[k].trim() === "" || draft[k] === loaded.draft[k]) return;
        const problem = validateWholeNumber(min, MAX_TOKENS)(draft[k]);
        if (problem !== undefined) errors[k] = problem;
      };
      check("contextWindow", MIN_WINDOW);
      check("maxOutput", 1);
      if (!editing && draft.id !== "") {
        const problem = validateModelId(draft.id);
        if (problem !== undefined) errors["id"] = problem;
      }
      if (draft.effort === "levels") {
        const levels = levelsOf(draft.levels);
        if (levels.length === 0 || levels.length > MAX_LEVELS || levels.some((l) => l.length > MAX_LEVEL)) errors["levels"] = t("ui.model_editor.enter_1_to_8_short_levels");
      }
      const idle = editing ? JSON.stringify(draft) === JSON.stringify(loaded.draft) : draft.id.trim() === "";
      return {
        primary: editing ? t("ui.model_editor.save_model") : t("ui.model_editor.add_model"),
        disabled: idle || Object.keys(errors).length > 0,
        footnote: t("ui.model_editor.applies_to_this_model_only"),
        errors,
      };
    },

    compare(current, mine) {
      const label: Record<keyof ModelDraft, string> = {
        id: t("ui.model_editor.model_id"), contextWindow: t("ui.model_editor.context_window"), maxOutput: t("ui.model_editor.largest_answer"),
        tools: t("presentation.model_api_page.tools"), images: t("presentation.model_api_page.images"), thinking: t("presentation.model_api_page.thinking"),
        effort: t("presentation.endpoints_page.effort"), levels: t("ui.model_editor.effort_levels"),
      };
      const word = (v: string): string => v === "" ? "-" : v === "yes" ? t("ui.model_editor.supported") : v === "no" ? t("ui.model_editor.not_supported") : v === "unknown" ? t("ui.model_editor.not_stated") : v === "auto" ? t("ui.model_editor.effort_auto") : v === "none" ? t("ui.model_editor.effort_none") : v === "levels" ? t("ui.model_editor.effort_manual") : shown(v, 120);
      return KEYS.filter((k) => current.draft[k] !== mine[k]).map((k) => ({ label: label[k], current: word(current.draft[k]), proposed: word(mine[k]), changed: true }));
    },

    submit: ({ target, draft, loaded }) => withResource(endpointKey(target.scope ?? ""), async () => {
      const gone = { type: "errors", banner: { tone: "error", title: t("ui.model_api_flow.that_endpoint_no_longer_exists") } } as const;
      const changed = { type: "errors", banner: { tone: "warn", title: t("ui.model_api_flow.changed_elsewhere") } } as const;
      // Read again now that it is this write's turn: only this model is changed, on what is stored now.
      const e = await freshEndpoint(deps, target.scope ?? "");
      if (!e) return gone;
      // The id of an existing model is the target's, whatever the page sent.
      const id = target.id ?? draft.id.trim();
      const existing = e.models.find((m) => m.id === id);
      if (target.id !== undefined) {
        if (!existing) return { type: "errors", banner: { tone: "error", title: t("ui.model_editor.that_model_no_longer_exists") } };
        if (revisionOf(e, existing) !== loaded.revision) return changed;
      } else {
        if (revisionOf(e, undefined) !== loaded.revision) return changed;
        const problem = validateModelId(id) ?? (existing ? t("ui.model_api_flow.that_model_is_already_listed") : undefined);
        if (problem !== undefined) return { type: "errors", errors: { id: problem } };
      }
      const wire = wireEndpoint(e);
      const stored = wire.models.find((m) => m.id === id);
      const entry = wireDraft(id, draft, loaded.draft, stored);
      const models = stored ? wire.models.map((m) => (m === stored ? entry : m)) : [...wire.models, entry];
      const outcome = await putEndpoint(deps, e, { ...wire, models });
      if (outcome !== "saved") return outcome === "gone" ? gone : changed;
      return { type: "done", focus: { route: "subagent", tab: "models", id: modelWire(e.id, id) } };
    }),
  };
}
