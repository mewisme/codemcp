// The routing editor: the models that can be chosen at the left, the order they are tried in at the right, one Save at the
// bottom. The draft lives here (kept in the page state, so it survives a redraw or a hidden tab); the host re-reads the facts
// and the gateway refuses a save built on an older revision.
import * as React from "react";
import "@/theme/routing-editor.css";
import {
  addRef, dropDraft, editDraft, effortFlag, effortOptions, moveRef, refsToSave, removeRef, routeKey, sameRefs, searchModels, setRefEffort, shownRefs, supportFor,
  type Drafts, type EffortFlag, type RouteModel, type RouteRef,
} from "@/ui/routing/draft";
import type { RoutingView, RoutingWorkload } from "@/ui/routing/types";
import { loadState, saveState, send } from "@/lib/bridge";
import { announce, onRoutingResult } from "@/lib/host-state";
import { t } from "@/lib/i18n";
import { Icon } from "@/components/app/icon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

interface Kept { selected: RoutingWorkload; drafts: Drafts }

const pageState = (): Record<string, unknown> => { const s = loadState(); return typeof s === "object" && s !== null ? (s as Record<string, unknown>) : {}; };
const nameOf = (r: { endpoint: string; model: string }): string => `${r.endpoint}/${r.model}`;

function supportText(m: RouteModel): string {
  if (m.effort.kind === "levels") return t("web.routing.levels", { count: m.effort.levels.length });
  return m.effort.kind === "none" ? t("web.routing.no_effort") : t("web.routing.auto_only");
}

const flagText = (flag: EffortFlag, effort: string): string =>
  flag === "notOffered" ? t("web.routing.flag_not_offered", { effort }) : flag === "unverified" ? t("web.routing.flag_unverified", { effort }) : t("web.routing.flag_unsupported", { effort });

export function RoutingEditor({ view }: { view: RoutingView }) {
  const [kept] = React.useState(() => pageState()["routing"] as Kept | undefined);
  const [selected, setSelected] = React.useState<RoutingWorkload>(kept?.selected ?? view.workloads[0]!.id);
  const [drafts, setDrafts] = React.useState<Drafts>(kept?.drafts ?? {});
  const [query, setQuery] = React.useState("");
  const [busy, setBusy] = React.useState<"save" | "sync" | undefined>(undefined);
  const root = React.useRef<HTMLElement>(null);
  const focusKeys = React.useRef<string[]>([]);

  // A block body: the editor API returns the saved object, which React would otherwise call as the effect cleanup.
  React.useEffect(() => { saveState({ ...pageState(), routing: { selected, drafts } satisfies Kept }); }, [selected, drafts]);
  React.useEffect(() => onRoutingResult((r) => {
    setBusy(undefined);
    announce(r.outcome === "saved" || r.outcome === "synced" ? "info" : "error", r.text);
    // The fresh facts arrive before this answer, so the saved list already shows what was written.
    if (r.outcome === "saved" && r.workload !== undefined) setDrafts((d) => dropDraft(d, r.workload!));
  }), []);
  React.useEffect(() => {
    const keys = focusKeys.current;
    if (keys.length === 0 || root.current === null) return;
    focusKeys.current = [];
    const all = [...root.current.querySelectorAll<HTMLButtonElement | HTMLInputElement>("[data-key]")];
    for (const k of keys) { const el = all.find((x) => x.dataset["key"] === k && !x.disabled); if (el) { el.focus(); return; } }
  });

  const saved = view.saved[selected];
  const draft = drafts[selected];
  const refs = shownRefs(drafts, selected, saved);
  const dirty = draft !== undefined && !sameRefs(draft.refs, saved);
  const stale = dirty && !sameRefs(draft.base, saved);
  const supports = new Map(view.models.map((m) => [routeKey(m), m.effort]));
  const byKey = new Map(view.models.map((m) => [routeKey(m), m]));
  const chosen = new Set(refs.map(routeKey));
  const full = refs.length >= view.max;
  const savable = refsToSave(refs, view.models, view.max);
  const workloadLabel = view.workloads.find((w) => w.id === selected)?.label ?? selected;

  const edit = (next: readonly RouteRef[]): void => {
    if (next === refs) return;
    setDrafts((d) => editDraft(d, selected, saved, next));
  };
  const discard = (): void => setDrafts((d) => dropDraft(d, selected));
  const save = (): void => {
    if (savable === undefined) return;
    setBusy("save");
    send({ type: "routing.save", workload: selected, revision: view.revision, refs: savable });
  };
  const move = (i: number, delta: -1 | 1): void => {
    const id = nameOf(refs[i]!);
    focusKeys.current = delta < 0 ? [`routing:up:${id}`, `routing:down:${id}`] : [`routing:down:${id}`, `routing:up:${id}`];
    edit(moveRef(refs, i, delta));
  };
  const remove = (i: number): void => {
    const neighbour = refs[i + 1] ?? refs[i - 1];
    focusKeys.current = [...(neighbour ? [`routing:remove:${nameOf(neighbour)}`] : []), "routing:search"];
    edit(removeRef(refs, i));
  };

  const matches = searchModels(view.models, query);
  return (
    <section className="cc-route" ref={root} aria-labelledby="cc-route-title">
      <header className="cc-route-head">
        <h2 id="cc-route-title">{t("web.routing.title")}</h2>
        <Select value={selected} onValueChange={(v) => setSelected(v as RoutingWorkload)}>
          <SelectTrigger size="sm" aria-label={t("web.routing.workload")} data-key="routing:workload"><SelectValue /></SelectTrigger>
          <SelectContent>{view.workloads.map((w) => <SelectItem key={w.id} value={w.id}>{w.label}{drafts[w.id] !== undefined && !sameRefs(drafts[w.id]!.refs, view.saved[w.id]) ? ` · ${t("web.routing.edited")}` : ""}</SelectItem>)}</SelectContent>
        </Select>
      </header>
      {stale ? (
        <div role="alert" className="cc-route-stale">
          <p>{t("web.routing.stale")}</p>
          <Button type="button" size="sm" variant="outline" data-key="routing:load" onClick={discard}>{t("web.routing.load_saved")}</Button>
        </div>
      ) : null}
      <div className="cc-route-columns">
        <div className="cc-route-column">
          <div className="cc-route-column-head">
            <h3>{t("web.routing.available")}</h3>
            <Button type="button" size="sm" variant="ghost" data-key="routing:sync" disabled={busy !== undefined} onClick={() => { setBusy("sync"); send({ type: "routing.sync" }); }}><Icon name="sync" />{t("web.routing.sync")}</Button>
          </div>
          <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("web.routing.search")} aria-label={t("web.routing.search")} data-key="routing:search" />
          {matches.length === 0 ? <p className="cc-route-note">{view.models.length === 0 ? t("web.routing.no_models") : t("web.routing.none_match")}</p> : (
            <ul className="cc-route-list cc-route-available">
              {matches.map((m) => {
                const added = chosen.has(routeKey(m));
                const note = view.notes[routeKey(m)];
                return (
                  <li key={routeKey(m)} data-added={added || undefined}>
                    <button type="button" className="cc-route-add" data-key={`routing:add:${nameOf(m)}`} aria-label={added ? t("web.routing.added", { model: m.model, profile: m.profile }) : t("web.routing.add", { model: m.model, profile: m.profile })} aria-disabled={added || full} onClick={() => edit(addRef(refs, m, view.max))}>
                      <span className="cc-route-name"><strong>{m.model}</strong><span>{m.profile} · {supportText(m)}{note !== undefined ? ` · ${note}` : ""}</span></span>
                      <Icon name={added ? "check" : "add"} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <div className="cc-route-column">
          <div className="cc-route-column-head">
            <h3>{t("web.routing.order", { max: view.max })}</h3>
            <Button type="button" size="sm" variant="ghost" data-key="routing:clear" disabled={refs.length === 0} onClick={() => edit([])}>{t("web.routing.auto_choose")}</Button>
          </div>
          {refs.length === 0 ? <p className="cc-route-note">{t("web.routing.empty")}</p> : (
            <ol className="cc-route-list cc-route-selected" aria-label={t("web.routing.order_of", { work: workloadLabel })}>
              {refs.map((r, i) => {
                const listed = byKey.get(routeKey(r));
                const support = supportFor(supports, r);
                const flag = effortFlag(r.effort, support);
                const options = effortOptions(r.effort, support);
                const id = nameOf(r);
                const note = listed === undefined ? t("web.routing.not_listed") : view.notes[routeKey(r)];
                return (
                  <li key={routeKey(r)} data-route-row={id}>
                    <span className="cc-route-name"><strong>{i + 1}. {r.model}</strong><span>{listed?.profile ?? r.endpoint}</span></span>
                    <span className="cc-route-controls">
                      <Select value={String(options.indexOf(r.effort))} onValueChange={(v) => edit(setRefEffort(refs, i, options[Number(v)] ?? null))}>
                        <SelectTrigger size="sm" aria-label={t("web.routing.effort_of", { model: r.model })} aria-invalid={flag === "notOffered" || undefined} data-key={`routing:effort:${id}`}><SelectValue /></SelectTrigger>
                        <SelectContent>{options.map((o, n) => <SelectItem key={n} value={String(n)}>{o ?? t("web.routing.auto")}</SelectItem>)}</SelectContent>
                      </Select>
                      <Button type="button" size="icon-sm" variant="ghost" data-key={`routing:up:${id}`} aria-label={t("web.routing.move_up", { model: r.model })} disabled={i === 0} onClick={() => move(i, -1)}><Icon name="arrow-up" /></Button>
                      <Button type="button" size="icon-sm" variant="ghost" data-key={`routing:down:${id}`} aria-label={t("web.routing.move_down", { model: r.model })} disabled={i === refs.length - 1} onClick={() => move(i, 1)}><Icon name="arrow-down" /></Button>
                      <Button type="button" size="icon-sm" variant="ghost" data-key={`routing:remove:${id}`} aria-label={t("web.routing.remove", { model: r.model })} onClick={() => remove(i)}><Icon name="close" /></Button>
                    </span>
                    {flag !== undefined && r.effort !== null ? <p className="cc-route-flag">{flagText(flag, r.effort)}</p> : null}
                    {note !== undefined ? <p className="cc-route-flag">{note}</p> : null}
                  </li>
                );
              })}
            </ol>
          )}
          <p className="cc-route-note">{full ? t("web.routing.full", { max: view.max }) : t("web.routing.order_hint")}</p>
        </div>
      </div>
      <footer className="cc-route-footer">
        <p>{t("web.routing.footer")}</p>
        <Button type="button" size="sm" variant="ghost" data-key="routing:cancel" disabled={!dirty || busy === "save"} onClick={discard}>{t("web.routing.cancel")}</Button>
        <Button type="button" size="sm" data-key="routing:save" disabled={!dirty || stale || savable === undefined || busy !== undefined} onClick={save}><Icon name="check" />{t("web.routing.save")}</Button>
      </footer>
    </section>
  );
}
