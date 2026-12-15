// Host-resolved settings: a category list (one group at a time) while browsing, every matching group as an accordion while the
// host's search is active. Host validation and saves are unchanged.
import * as React from "react";
import type { Block } from "@/ui/presentation/blocks";
import { t } from "@/lib/i18n";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { FormBlock } from "@/webview/control-center/forms/form-block";
import { Blocks } from "@/webview/control-center/blocks";

type Groups = Extract<Block, { t: "settingsGroups" }>;

// Kept across redraws and sections, like the old page.
let selected = "settings.general";
const collapsed = new Set<string>();

export function SettingsGroupsBlock({ b }: { b: Groups }) {
  const [choice, setChoice] = React.useState(selected);
  const [, bump] = React.useReducer((x: number) => x + 1, 0);
  const searching = b.query.trim() !== "";
  const active = b.groups.find((g) => g.id === choice) ?? b.groups[0];

  // One card holds the search box, its note and (while browsing) the category list, in the same place in both modes
  // so typing never remounts the search input.
  const card = (
    <div className="cc-settings-card">
      <Blocks blocks={b.head} />
      {searching ? null : (
        <nav aria-label={t("web.legacy.settings_layout.settings")} className="cc-settings-nav">
          {b.groups.map((g) => (
            <button key={g.id} type="button" data-key={`settings:${g.id}`} aria-current={active?.id === g.id ? "page" : undefined}
              onClick={() => { selected = g.id; setChoice(g.id); }}
              className="[overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring">
              {g.title}
            </button>
          ))}
        </nav>
      )}
    </div>
  );

  if (searching) {
    const open = b.groups.filter((g) => !collapsed.has(g.id)).map((g) => g.id);
    return (
      <div className="@container/settings my-3 grid gap-3">
        {card}
        <Accordion type="multiple" value={open} onValueChange={(v) => { collapsed.clear(); for (const g of b.groups) if (!v.includes(g.id)) collapsed.add(g.id); bump(); }}>
          {b.groups.map((g) => (
            <AccordionItem key={g.id} value={g.id}>
              <AccordionTrigger className="px-3 font-semibold [overflow-wrap:anywhere]">{g.title}</AccordionTrigger>
              <AccordionContent className="px-3">{g.forms.map((f) => <FormBlock key={f.formId} form={f} />)}</AccordionContent>
            </AccordionItem>
          ))}
        </Accordion>
      </div>
    );
  }
  return (
    <div className="@container/settings my-3 grid items-start gap-x-6 gap-y-3 @2xl/settings:grid-cols-[minmax(14rem,20rem)_minmax(0,1fr)]">
      {card}
      <div className="min-w-0">
        {active ? <section>{active.forms.map((f) => <FormBlock key={f.formId} form={f} />)}</section> : null}
      </div>
    </div>
  );
}