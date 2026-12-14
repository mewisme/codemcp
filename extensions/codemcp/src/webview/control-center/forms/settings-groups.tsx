// Host-resolved settings: a category list (one group at a time) while browsing, every matching group as an accordion while the
// host's search is active. Host validation and saves are unchanged.
import * as React from "react";
import type { Block } from "@/ui/presentation/blocks";
import { tr } from "@/lib/i18n";
import { cn } from "cn";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { FormBlock } from "@/webview/control-center/forms/form-block";

type Groups = Extract<Block, { t: "settingsGroups" }>;

// Kept across redraws and sections, like the old page.
let selected = "settings.general";
const collapsed = new Set<string>();

export function SettingsGroupsBlock({ b }: { b: Groups }) {
  const [choice, setChoice] = React.useState(selected);
  const [, bump] = React.useReducer((x: number) => x + 1, 0);
  const searching = b.query.trim() !== "";
  const active = b.groups.find((g) => g.id === choice) ?? b.groups[0];

  if (searching) {
    const open = b.groups.filter((g) => !collapsed.has(g.id)).map((g) => g.id);
    return (
      <div className="@container/settings my-3">
        <p className="my-1 text-xs text-muted-foreground">{tr("Search settings")}</p>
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
    <div className="@container/settings my-3 grid gap-x-6 gap-y-3 @2xl/settings:grid-cols-[minmax(10rem,13rem)_minmax(0,1fr)]">
      <nav aria-label={tr("Settings")} className="flex min-w-0 flex-wrap gap-1.5 @2xl/settings:flex-col @2xl/settings:flex-nowrap @2xl/settings:gap-1">
        {b.groups.map((g) => (
          <button key={g.id} type="button" data-key={`settings:${g.id}`} aria-current={active?.id === g.id ? "page" : undefined}
            onClick={() => { selected = g.id; setChoice(g.id); }}
            className={cn("rounded-md border border-transparent px-2.5 py-1 text-left [overflow-wrap:anywhere] hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring", active?.id === g.id && "bg-[var(--vscode-list-activeSelectionBackground)] font-semibold text-[var(--vscode-list-activeSelectionForeground)]")}>
            {g.title}
          </button>
        ))}
      </nav>
      <div className="min-w-0">
        {active ? <section>{active.forms.map((f) => <FormBlock key={f.formId} form={f} />)}</section> : null}
      </div>
    </div>
  );
}
