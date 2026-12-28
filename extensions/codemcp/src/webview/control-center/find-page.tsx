// "Find a page": every page and section of the Control Center, searchable. With nothing typed it lists the five groups (and
// opens one); typing matches pages and sections directly. cmdk gives arrow keys and Enter; Escape closes (the caller returns
// focus to the button that opened it), choosing an entry moves it to the title of the chosen page.
import * as React from "react";
import type { FindEntry, NavGroup } from "@/ui/presentation/blocks";
import { t } from "@/lib/i18n";
import { send } from "@/lib/bridge";
import { Icon } from "@/components/app/icon";
import { requestTitleFocus } from "@/components/app/press";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";

/** Matching ignores case and Vietnamese marks, so "quyen" finds "Quyền". */
const fold = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/gi, "d").toLowerCase();

/** Entries whose title, description or breadcrumb holds the typed text. */
export function searchPages(find: FindEntry[], query: string): FindEntry[] {
  const q = fold(query.trim());
  return q === "" ? [] : find.filter((e) => fold(`${e.trail.join(" ")} ${e.title} ${e.text}`).includes(q));
}

export function goTo(e: Pick<FindEntry, "route" | "action" | "target">): void {
  requestTitleFocus();
  send({ type: "navigate", route: e.route });
  if (e.action !== undefined) send(e.target !== undefined ? { type: "action", action: e.action, target: e.target } : { type: "action", action: e.action });
}

function Entry({ value, icon, title, text, onSelect }: { value: string; icon: string; title: string; text: string; onSelect: () => void }) {
  return (
    <CommandItem value={value} onSelect={onSelect} className="cc-find-item" data-key={`find:${value}`}>
      <span aria-hidden="true" className="cc-tile"><Icon name={icon} /></span>
      <span className="cc-row-copy"><span className="cc-row-title">{title}</span><span className="cc-row-text">{text}</span></span>
      <Icon name="chevron-right" className="cc-row-chevron" />
    </CommandItem>
  );
}

export function FindPage({ nav, find, onClose, onChoose, compact }: { nav: NavGroup[]; find: FindEntry[]; /** Left without choosing. */ onClose: () => void; /** An entry was chosen: its page is on its way. */ onChoose: () => void; compact: boolean }) {
  const [query, setQuery] = React.useState("");
  const [group, setGroup] = React.useState<NavGroup["id"]>();
  const groupLabel = (id: NavGroup["id"]): string => nav.find((g) => g.id === id)?.label ?? "";
  const icon = (e: FindEntry): string => nav.flatMap((g) => g.items).find((i) => i.route === e.route)?.icon ?? nav.find((g) => g.id === e.group)?.icon ?? "file";
  const q = fold(query.trim());
  const matches = searchPages(find, query);
  const open = (e: FindEntry): void => { goTo(e); onChoose(); };
  const inGroup = group === undefined ? [] : find.filter((e) => e.group === group && e.action === undefined && !e.id.includes("#"));

  return (
    <div className="cc-find" onKeyDown={(e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      onClose();
    }}>
      <div className="cc-find-head">
        <h1 id="page-title" className="cc-page-title">{compact ? t("web.nav.pages") : t("web.nav.find_title")}</h1>
        <button type="button" data-key="find:close" className="cc-find-close" onClick={onClose}>{t("web.nav.esc_to_close")}</button>
      </div>
      <Command shouldFilter={false} label={t("web.nav.find_title")} className="cc-find-command">
        <CommandInput autoFocus value={query} onValueChange={setQuery} placeholder={t("web.nav.search_placeholder")} data-key="find:input" />
        <CommandList className="cc-find-list">
          <CommandEmpty>{t("web.nav.no_match")}</CommandEmpty>
          {q !== "" ? (
            <CommandGroup heading={t("web.nav.results")}>
              {matches.map((e) => <Entry key={e.id} value={e.id} icon={icon(e)} title={e.title} text={e.trail.join(" / ")} onSelect={() => open(e)} />)}
            </CommandGroup>
          ) : group !== undefined ? (
            <CommandGroup heading={groupLabel(group)}>
              <CommandItem value="back" onSelect={() => setGroup(undefined)} className="cc-find-back" data-key="find:back"><Icon name="arrow-left" />{t("web.nav.all_groups")}</CommandItem>
              {inGroup.map((e) => <Entry key={e.id} value={e.id} icon={icon(e)} title={e.title} text={e.text} onSelect={() => open(e)} />)}
            </CommandGroup>
          ) : (
            <CommandGroup heading={t("web.nav.workspace")}>
              {nav.map((g) => <Entry key={g.id} value={g.id} icon={g.id === "overview" ? "folder" : g.icon} title={g.label} text={g.description}
                onSelect={() => { const only = g.id === "overview" ? find.find((e) => e.id === "overview") : undefined; if (only) open(only); else setGroup(g.id); }} />)}
            </CommandGroup>
          )}
        </CommandList>
      </Command>
      <p className="cc-find-hint" aria-hidden="true">{t("web.nav.keys_hint")}</p>
    </div>
  );
}
