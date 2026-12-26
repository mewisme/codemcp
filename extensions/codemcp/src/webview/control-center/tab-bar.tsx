// A section's tabs with that section's commands at the other end. The tabs and the commands are separate areas: the commands
// are never part of the tablist's arrow keys. When the line is too narrow, secondary commands fold into a menu first, and
// only then do the tabs become a picker that names the current one. Nothing is clipped or squeezed.
import * as React from "react";
import { Fragment } from "react";
import type { Button as HostButton } from "@/ui/presentation/actions";
import { t } from "@/lib/i18n";
import { barMode, type BarMode } from "@/lib/bar-mode";
import { ActionGroup } from "@/components/app/action-button";
import { keyOf, press } from "@/components/app/press";
import { Icon } from "@/components/app/icon";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

export interface TabEntry { value: string; key: string; label: string; count?: number; active: boolean; select: () => void }
/** Commands folded behind one "more" button, each with its reason when it cannot be used now. */
export function OverflowMenu({ items, label }: { items: HostButton[]; label: string }) {
  if (items.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="icon-sm" variant="ghost" data-key={`menu:${label}`} aria-label={label} title={label}><Icon name="ellipsis" /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {items.map((b, i) => (
          <Fragment key={keyOf(b)}>
            {b.section !== undefined && b.section !== items[i - 1]?.section ? (
              <>
                {i > 0 ? <DropdownMenuSeparator /> : null}
                <DropdownMenuLabel>{b.section}</DropdownMenuLabel>
              </>
            ) : null}
            <DropdownMenuItem data-key={keyOf(b)} variant={b.danger === true ? "destructive" : "default"} disabled={b.disabledReason !== undefined} onSelect={() => press(b)}>
              {b.icon !== undefined ? <Icon name={b.icon} /> : null}
              <span className="grid min-w-0">
                <span>{b.label}</span>
                {b.disabledReason !== undefined ? <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{b.disabledReason}</span> : null}
              </span>
            </DropdownMenuItem>
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function TabBar({ label, tabs, actions = [], menu = [] }: { label: string; tabs: TabEntry[]; actions?: HostButton[]; menu?: HostButton[] }) {
  const host = React.useRef<HTMLDivElement>(null);
  const ruler = React.useRef<HTMLDivElement>(null);
  const [mode, setMode] = React.useState<BarMode>("full");
  React.useLayoutEffect(() => {
    const bar = host.current;
    const probe = ruler.current;
    if (!bar || !probe) return;
    const measure = () => {
      const width = bar.clientWidth;
      if (width === 0) return;
      const part = (name: string) => (probe.querySelector<HTMLElement>(`[data-part="${name}"]`)?.offsetWidth ?? 0);
      setMode(barMode(width, part("tabs"), part("commands"), part("folded")));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    observer.observe(probe);
    return () => observer.disconnect();
  }, []);

  const main = actions.filter((b) => b.primary === true);
  const rest = actions.filter((b) => b.primary !== true);
  const more = t("web.tabs.more_actions", { section: label });
  const shown = mode === "full" ? actions : main;
  const folded = mode === "full" ? menu : [...rest, ...menu];
  const active = tabs.find((x) => x.active);
  const commands = shown.length > 0 || folded.length > 0;

  return (
    <div ref={host} className="cc-tabbar-line" data-mode={mode}>
      {mode === "picker" ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="sm" variant="outline" className="cc-tab-picker" data-key={`tabs:${label}`} aria-label={`${label}: ${active?.label ?? ""}`}>
              <span className="min-w-0 truncate">{active?.label}{active?.count !== undefined ? ` · ${active.count}` : ""}</span>
              <Icon name="chevron-down" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuRadioGroup value={active?.value ?? ""} onValueChange={(v) => tabs.find((x) => x.value === v)?.select()}>
              {tabs.map((x) => <DropdownMenuRadioItem key={x.value} value={x.value} data-key={x.key}>{x.label}{x.count !== undefined ? ` · ${x.count}` : ""}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        // One Tab stop, then Left/Right/Home/End (Radix). Manual activation: selecting a tab opens a page and moves focus to
        // its title, so arrows only move focus and Enter or Space selects.
        <Tabs activationMode="manual" value={active?.value ?? ""} onValueChange={(v) => tabs.find((x) => x.value === v)?.select()} className="cc-tabs">
          {/* The panel of a tab is the page itself (the host navigates), so the triggers carry no aria-controls to a panel that is not here. */}
          <TabsList variant="line" aria-label={label} className="group-data-horizontal/tabs:h-auto justify-start p-0">
            {tabs.map((x) => (
              <TabsTrigger key={x.value} value={x.value} data-key={x.key} aria-controls={undefined} className="h-auto flex-none px-3 py-1.5 text-[length:1em] whitespace-nowrap">
                {x.label}{x.count !== undefined ? <span className="cc-count">{x.count}</span> : null}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      )}
      {commands ? (
        <div className="cc-tab-commands">
          {shown.length > 0 ? <ActionGroup items={shown} /> : null}
          <OverflowMenu items={folded} label={more} />
        </div>
      ) : null}
      {/* Natural widths, measured off screen: no names, keys or focus of their own. */}
      <div ref={ruler} aria-hidden="true" className="cc-tab-ruler">
        <span data-part="tabs">{tabs.map((x) => <span key={x.value} className="cc-ruler-tab">{x.label}{x.count !== undefined ? <span className="cc-count">{x.count}</span> : null}</span>)}</span>
        <span data-part="commands">
          {actions.map((b) => <span key={keyOf(b)} className="cc-ruler-button">{b.icon !== undefined ? <Icon name={b.icon} /> : null}{b.iconOnly === true ? null : b.label}</span>)}
          {menu.length > 0 ? <span className="cc-ruler-more" /> : null}
        </span>
        <span data-part="folded">
          {main.map((b) => <span key={keyOf(b)} className="cc-ruler-button">{b.icon !== undefined ? <Icon name={b.icon} /> : null}{b.label}</span>)}
          {rest.length + menu.length > 0 ? <span className="cc-ruler-more" /> : null}
        </span>
      </div>
    </div>
  );
}
