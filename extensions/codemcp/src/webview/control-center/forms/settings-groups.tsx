// Host-resolved settings: a category list (one group at a time) while browsing. While the host's search is active: the fields
// with unsaved edits first (whatever the words match and whatever is collapsed), then every matching group as an accordion.
// Host validation and saves are unchanged.
import * as React from "react";
import { Pencil } from "lucide-react";
import type { Block } from "@/ui/presentation/blocks";
import { t } from "@/lib/i18n";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { FormBlock } from "@/webview/control-center/forms/form-block";
import { Blocks } from "@/webview/control-center/blocks";
import { formsStore, useFormsVersion } from "@/webview/control-center/forms/session";

type Groups = Extract<Block, { t: "settingsGroups" }>;

// Kept across redraws and sections, like the old page.
let selected = "settings.general";
const collapsed = new Set<string>();

/**
 * The fields of each form listed as being edited. It is taken when the words change (or their group is collapsed), so a field
 * never moves while it is being typed in; it leaves once its edit is saved or dropped.
 */
function usePinned(b: Groups): Map<string, Set<string>> {
  const state = React.useRef<{ query: string; pinned: Map<string, Set<string>> }>({ query: "", pinned: new Map() });
  const forms = b.groups.flatMap((g) => g.forms);
  for (const f of forms) formsStore.ingest(f);
  if (state.current.query !== b.query) {
    state.current = { query: b.query, pinned: new Map(b.query.trim() === "" ? [] : forms.map((f) => [f.formId, new Set(formsStore.dirtyIds(f))])) };
  }
  for (const f of forms) {
    const ids = state.current.pinned.get(f.formId);
    if (!ids) continue;
    const dirty = new Set(formsStore.dirtyIds(f));
    for (const id of ids) if (!dirty.has(id) && !document.activeElement?.closest(`[data-form="${f.formId}"] [data-field="${id}"]`)) ids.delete(id);
  }
  return state.current.pinned;
}

const NONE: ReadonlySet<string> = new Set();

export function SettingsGroupsBlock({ b }: { b: Groups }) {
  const [choice, setChoice] = React.useState(selected);
  const [, bump] = React.useReducer((x: number) => x + 1, 0);
  useFormsVersion();
  const pinned = usePinned(b);
  const searching = b.query.trim() !== "";
  const active = b.groups.find((g) => g.id === choice) ?? b.groups[0];
  const open = b.groups.filter((g) => !collapsed.has(g.id)).map((g) => g.id);
  const choose = (id: string): void => { selected = id; setChoice(id); };
  const label = t("web.legacy.settings_layout.settings");

  const editing = searching ? b.groups.flatMap((g) => g.forms.filter((f) => (pinned.get(f.formId)?.size ?? 0) > 0).map((f) => {
    const ids = pinned.get(f.formId)!;
    const rows = formsStore.shown(f).filter((x) => ids.has(x.id)).length;
    return { group: g, form: f, ids, rows, outside: [...ids].some((id) => !f.matches?.includes(id)) };
  })) : [];
  const results = searching ? b.groups.flatMap((g) => {
    const rows = g.forms.reduce((n, f) => n + formsStore.shown(f).filter((x) => !pinned.get(f.formId)?.has(x.id)).length, 0);
    const extra = (g.blocks ?? []).reduce((n, x) => n + (x.t === "rows" ? x.items.length : 0), 0);
    return rows > 0 || g.blocks ? [{ group: g, rows: rows + extra }] : [];
  }) : [];
  const editingCount = editing.reduce((n, e) => n + e.rows, 0);
  const resultCount = results.reduce((n, r) => n + r.rows, 0);

  // Save or Cancel took the last edited field (and its buttons) away: the keyboard goes back to the search box.
  const root = React.useRef<HTMLDivElement>(null);
  const hadEditing = React.useRef(false);
  React.useLayoutEffect(() => {
    if (hadEditing.current && editing.length === 0 && searching && document.activeElement === document.body) root.current?.querySelector<HTMLInputElement>(".cc-settings-search input")?.focus();
    hadEditing.current = editing.length > 0;
  });

  const collapse = (openIds: string[]): void => {
    collapsed.clear();
    for (const { group: g } of results) {
      if (openIds.includes(g.id)) continue;
      collapsed.add(g.id);
      // Edits made among the results stay in sight when their group is closed.
      for (const f of g.forms) for (const id of formsStore.dirtyIds(f)) pinned.get(f.formId)?.add(id);
    }
    bump();
  };

  // The search box is the first child in both modes, so typing never remounts its input.
  return (
    <div className="cc-settings-layout" ref={root}>
      <div className="cc-settings-search"><Blocks blocks={b.head} /></div>
      {editing.length > 0 ? (
        <section className="cc-settings-editing" aria-label={t("web.forms.settings_groups.editing", { count: editingCount })}>
          <div className="cc-settings-part-heading">
            <h3 className="cc-subsection-title">{t("web.forms.settings_groups.editing", { count: editingCount })}</h3>
            {editing.some((e) => e.outside) ? <span className="cc-settings-outside"><Pencil aria-hidden="true" className="size-3.5" />{t("web.forms.settings_groups.outside_results")}</span> : null}
          </div>
          {editing.map((e) => <FormBlock key={e.form.formId} form={e.form} settings={{ title: e.group.title }} part={{ kind: "editing", pinned: e.ids }} />)}
        </section>
      ) : null}
      {searching ? (
        <div className="cc-settings-results">
          {resultCount > 0 ? <h3 className="cc-subsection-title">{t("web.forms.settings_groups.results", { count: resultCount })}</h3> : null}
          <Accordion type="multiple" value={open} onValueChange={collapse}>
            {results.map(({ group: g }) => (
              <AccordionItem key={g.id} value={g.id}>
                <AccordionTrigger className="font-semibold [overflow-wrap:anywhere]">{g.title}</AccordionTrigger>
                <AccordionContent>
                  {g.forms.map((f) => <FormBlock key={f.formId} form={f} settings={{ title: g.title }} part={{ kind: "results", pinned: pinned.get(f.formId) ?? NONE }} />)}
                  {g.blocks ? <Blocks blocks={g.blocks} /> : null}
                </AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        </div>
      ) : active ? (
        <div className="cc-settings-columns">
          <nav aria-label={label} className="cc-settings-nav">
            {b.groups.map((g) => (
              <button key={g.id} type="button" data-key={`settings:${g.id}`} aria-current={active.id === g.id ? "page" : undefined}
                onClick={() => choose(g.id)} className="[overflow-wrap:anywhere]">
                {g.title}
              </button>
            ))}
          </nav>
          <Select value={active.id} onValueChange={choose}>
            <SelectTrigger className="cc-settings-select" aria-label={label} data-key="settings:select"><SelectValue /></SelectTrigger>
            <SelectContent>{b.groups.map((g) => <SelectItem key={g.id} value={g.id}>{g.title}</SelectItem>)}</SelectContent>
          </Select>
          <section className="cc-settings-content" aria-label={active.title}>
            {active.forms.length === 0 ? <h3 className="cc-subsection-title">{active.title}</h3> : null}
            {active.forms.map((f) => <FormBlock key={f.formId} form={f} settings={{ title: active.title }} />)}
            {active.blocks ? <Blocks blocks={active.blocks} /> : null}
          </section>
        </div>
      ) : null}
    </div>
  );
}