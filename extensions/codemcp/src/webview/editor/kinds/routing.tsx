// The routing editor's fields: the models that can be chosen, and the order they are tried in. The shell holds the draft and
// owns Save; Sync asks the host to read the model lists again and never writes the routing.
import * as React from "react";
import "@/theme/routing-editor.css";
import {
  addRef, effortFlag, effortOptions, moveRef, removeRef, routeKey, searchModels, setRefEffort, supportFor,
  type EffortFlag, type RouteModel, type RouteRef,
} from "@/ui/routing/draft";
import type { RoutingData, RoutingDraft } from "@/ui/routing/types";
import type { EditorFormProps } from "@/webview/editor/types";
import { t } from "@/lib/i18n";
import { Icon } from "@/components/app/icon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const nameOf = (r: { endpoint: string; model: string }): string => `${r.endpoint}/${r.model}`;

function supportText(m: RouteModel): string {
  if (m.effort.kind === "levels") return t("web.routing.levels", { count: m.effort.levels.length });
  return m.effort.kind === "none" ? t("web.routing.no_effort") : t("web.routing.auto_only");
}

const flagText = (flag: EffortFlag, effort: string): string =>
  flag === "notOffered" ? t("web.routing.flag_not_offered", { effort }) : flag === "unverified" ? t("web.routing.flag_unverified", { effort }) : t("web.routing.flag_unsupported", { effort });

export function RoutingForm({ draft, data, errors, disabled, change, action }: EditorFormProps<RoutingDraft, RoutingData>) {
  const [query, setQuery] = React.useState("");
  const [moved, setMoved] = React.useState("");
  const root = React.useRef<HTMLDivElement>(null);
  const focusKeys = React.useRef<string[]>([]);

  React.useEffect(() => {
    const keys = focusKeys.current;
    if (keys.length === 0 || root.current === null) return;
    focusKeys.current = [];
    const all = [...root.current.querySelectorAll<HTMLButtonElement | HTMLInputElement>("[data-key]")];
    for (const k of keys) { const el = all.find((x) => x.dataset["key"] === k && !x.disabled); if (el) { el.focus(); return; } }
  });

  const { refs } = draft;
  const supports = new Map(data.models.map((m) => [routeKey(m), m.effort]));
  const byKey = new Map(data.models.map((m) => [routeKey(m), m]));
  const chosen = new Set(refs.map(routeKey));
  const full = refs.length >= data.max;

  const edit = (next: readonly RouteRef[]): void => {
    if (next !== refs && !disabled) change({ refs: [...next] });
  };
  /** Moves one row and keeps the focus on `focus` of that row (or its other arrow at either end). */
  const move = (i: number, delta: -1 | 1, focus: string): void => {
    const next = moveRef(refs, i, delta);
    if (next === refs || disabled) return;
    const r = refs[i]!;
    const id = nameOf(r);
    focusKeys.current = [`routing:${focus}:${id}`, `routing:${delta < 0 ? "down" : "up"}:${id}`];
    setMoved(t("web.routing.moved", { model: r.model, position: i + delta + 1 }));
    edit(next);
  };
  const remove = (i: number): void => {
    const neighbour = refs[i + 1] ?? refs[i - 1];
    focusKeys.current = [...(neighbour ? [`routing:remove:${nameOf(neighbour)}`] : []), "routing:search"];
    edit(removeRef(refs, i));
  };
  /** Alt+Up and Alt+Down on any control of a row move the row. */
  const rowKeys = (i: number) => (e: React.KeyboardEvent<HTMLLIElement>): void => {
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    e.stopPropagation();
    const control = (e.target as HTMLElement).dataset["key"]?.split(":")[1] ?? "remove";
    move(i, e.key === "ArrowUp" ? -1 : 1, control);
  };

  const matches = searchModels(data.models, query);
  return (
    <div className="cm-editor-groups cm-route" data-columns="2" ref={root}>
      <section className="cm-editor-group" aria-labelledby="cm-route-available">
        <div className="cm-route-head">
          <h2 id="cm-route-available">{t("web.routing.available")}</h2>
          <Button type="button" size="sm" variant="ghost" data-key="routing:sync" disabled={disabled} onClick={() => action("sync")}><Icon name="sync" />{t("web.routing.sync")}</Button>
        </div>
        <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }} placeholder={t("web.routing.search")} aria-label={t("web.routing.search")} data-key="routing:search" data-field="search" />
        {matches.length === 0 ? <p className="cm-editor-hint">{data.models.length === 0 ? t("web.routing.no_models") : t("web.routing.none_match")}</p> : (
          <ul className="cm-route-list cm-route-available">
            {matches.map((m) => {
              const added = chosen.has(routeKey(m));
              const note = data.notes[routeKey(m)];
              return (
                <li key={routeKey(m)}>
                  <button type="button" className="cm-route-add" data-key={`routing:add:${nameOf(m)}`} aria-label={added ? t("web.routing.added", { model: m.model, profile: m.profile }) : t("web.routing.add", { model: m.model, profile: m.profile })} aria-disabled={added || full || disabled} onClick={() => edit(addRef(refs, m, data.max))}>
                    <span className="cm-route-name"><strong>{m.model}</strong><span>{m.profile} · {supportText(m)}{note !== undefined ? ` · ${note}` : ""}</span></span>
                    <Icon name={added ? "check" : "add"} />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      <section className="cm-editor-group" aria-labelledby="cm-route-order" data-field="refs" tabIndex={-1}>
        <div className="cm-route-head">
          <h2 id="cm-route-order">{t("web.routing.order", { max: data.max })}</h2>
          <Button type="button" size="sm" variant="ghost" data-key="routing:clear" disabled={disabled || refs.length === 0} onClick={() => edit([])}>{t("web.routing.auto_choose")}</Button>
        </div>
        {errors["refs"] !== undefined ? <p className="cm-editor-error" role="alert">{errors["refs"]}</p> : null}
        {refs.length === 0 ? <p className="cm-editor-hint">{t("web.routing.empty")}</p> : (
          <ol className="cm-route-list cm-route-selected" aria-label={t("web.routing.order_of", { work: data.label })}>
            {refs.map((r, i) => {
              const listed = byKey.get(routeKey(r));
              const support = supportFor(supports, r);
              const flag = effortFlag(r.effort, support);
              const options = effortOptions(r.effort, support);
              const id = nameOf(r);
              const note = listed === undefined ? t("web.routing.not_listed") : data.notes[routeKey(r)];
              return (
                <li key={routeKey(r)} data-route-row={id} data-missing={listed === undefined || undefined} onKeyDown={rowKeys(i)}>
                  <span className="cm-route-name"><strong>{i + 1}. {r.model}</strong><span>{listed?.profile ?? r.endpoint}</span></span>
                  <span className="cm-route-controls">
                    <Select value={String(options.indexOf(r.effort))} disabled={disabled} onValueChange={(v) => edit(setRefEffort(refs, i, options[Number(v)] ?? null))}>
                      <SelectTrigger size="sm" aria-label={t("web.routing.effort_of", { model: r.model })} aria-invalid={flag === "notOffered" || undefined} data-key={`routing:effort:${id}`}><SelectValue /></SelectTrigger>
                      <SelectContent>{options.map((o, n) => <SelectItem key={n} value={String(n)}>{o ?? t("web.routing.auto")}</SelectItem>)}</SelectContent>
                    </Select>
                    <Button type="button" size="icon-sm" variant="ghost" data-key={`routing:up:${id}`} aria-label={t("web.routing.move_up", { model: r.model })} disabled={disabled || i === 0} onClick={() => move(i, -1, "up")}><Icon name="arrow-up" /></Button>
                    <Button type="button" size="icon-sm" variant="ghost" data-key={`routing:down:${id}`} aria-label={t("web.routing.move_down", { model: r.model })} disabled={disabled || i === refs.length - 1} onClick={() => move(i, 1, "down")}><Icon name="arrow-down" /></Button>
                    <Button type="button" size="icon-sm" variant="ghost" data-key={`routing:remove:${id}`} aria-label={t("web.routing.remove", { model: r.model })} disabled={disabled} onClick={() => remove(i)}><Icon name="close" /></Button>
                  </span>
                  {flag !== undefined && r.effort !== null ? <p className="cm-route-flag">{flagText(flag, r.effort)}</p> : null}
                  {note !== undefined ? <p className="cm-route-flag">{note}</p> : null}
                </li>
              );
            })}
          </ol>
        )}
        <p className="cm-editor-hint">{full ? t("web.routing.full", { max: data.max }) : t("web.routing.order_hint")}</p>
        <p className="sr-only" role="status">{moved}</p>
      </section>
    </div>
  );
}
