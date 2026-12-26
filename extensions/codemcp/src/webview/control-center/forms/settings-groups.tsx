// Host-resolved settings: a category list (one group at a time) while browsing, every matching group as an accordion while the
// host's search is active. Host validation and saves are unchanged.
import * as React from "react";
import type { Block } from "@/ui/presentation/blocks";
import { t } from "@/lib/i18n";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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
  const open = b.groups.filter((g) => !collapsed.has(g.id)).map((g) => g.id);
  const choose = (id: string): void => { selected = id; setChoice(id); };
  const label = t("web.legacy.settings_layout.settings");

  // The search box is the first child in both modes, so typing never remounts its input.
  return (
    <div className="cc-settings-layout">
      <div className="cc-settings-search"><Blocks blocks={b.head} /></div>
      {searching ? (
        <Accordion type="multiple" value={open} onValueChange={(v) => { collapsed.clear(); for (const g of b.groups) if (!v.includes(g.id)) collapsed.add(g.id); bump(); }}>
          {b.groups.map((g) => (
            <AccordionItem key={g.id} value={g.id}>
              <AccordionTrigger className="font-semibold [overflow-wrap:anywhere]">{g.title}</AccordionTrigger>
              <AccordionContent>{g.forms.map((f) => <FormBlock key={f.formId} form={f} settings={{ title: g.title, path: true }} />)}{g.blocks ? <Blocks blocks={g.blocks} /> : null}</AccordionContent>
            </AccordionItem>
          ))}
        </Accordion>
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