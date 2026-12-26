// The one header: workspace, Overview and four menus, search and the status chip. When the labels do not fit (narrow tab,
// long translations, large text) it becomes a Pages button, the page title and the chip's mark.
import * as React from "react";
import type { NavGroup, Shell } from "@/ui/presentation/blocks";
import type { Route } from "@/ui/presentation/actions";
import { t } from "@/lib/i18n";
import { Icon } from "@/components/app/icon";
import { press } from "@/components/app/press";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ActivityChip, ActivityTrigger } from "@/webview/control-center/activity-popover";

/** True when the header's full form is wider than the header. The full form stays laid out (hidden) so it can be measured. */
function useCompact(): [boolean, React.RefObject<HTMLElement | null>, React.RefObject<HTMLDivElement | null>] {
  const [compact, setCompact] = React.useState(false);
  const header = React.useRef<HTMLElement>(null);
  const full = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    const h = header.current;
    const f = full.current;
    if (!h || !f || typeof ResizeObserver === "undefined") return;
    const measure = (): void => setCompact(f.scrollWidth > h.clientWidth);
    const o = new ResizeObserver(measure);
    o.observe(h);
    o.observe(f);
    measure();
    return () => o.disconnect();
  }, []);
  return [compact, header, full];
}

function Menu({ g }: { g: NavGroup }) {
  const active = g.items.some((i) => i.active);
  const count = g.items.reduce((n, i) => n + (i.badge ?? 0), 0);
  // Opening another page hands the focus to its heading; the menu must not take it back to its trigger when it closes.
  const leaving = React.useRef(false);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-key={`group:${g.id}`} className="cc-tab" data-active={active ? "true" : undefined} aria-current={active ? "true" : undefined}>
          <span>{g.label}</span>
          {count > 0 ? <span className="cc-dot"><span className="sr-only">{`, ${g.items.filter((i) => i.badge).map((i) => i.badgeLabel).join(", ")}`}</span></span> : null}
          <Icon name="chevron-down" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" onCloseAutoFocus={(e) => { if (leaving.current) { leaving.current = false; e.preventDefault(); } }}>
        {g.items.map((i) => (
          <DropdownMenuItem key={i.route} data-key={`nav:${i.route}`} aria-current={i.active ? "page" : undefined} className="cc-menu-item" onSelect={() => { leaving.current = !i.active; press({ label: i.label, route: i.route }); }}>
            <Icon name={i.icon} />
            <span className="min-w-0 flex-1">{i.label}</span>
            {i.badge ? <><span aria-hidden="true" className="cc-count">{i.badge}</span><span className="sr-only">{`, ${i.badgeLabel ?? ""}`}</span></> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function Header({ shell, route, title, finding, onFind, searchRef, onCompact }: {
  shell: Shell; route: Route; title: string; finding: boolean; onFind: () => void; searchRef: React.RefObject<HTMLButtonElement | null>; onCompact: (compact: boolean) => void;
}) {
  const [compact, header, full] = useCompact();
  React.useEffect(() => onCompact(compact), [compact, onCompact]);
  const overview = shell.nav.find((g) => g.id === "overview")?.items[0];
  const search = (
    <button ref={compact ? undefined : searchRef} type="button" data-key="find:open" className="cc-icon-button" aria-label={t("web.nav.find_title")} title={t("web.nav.find_title")} aria-expanded={finding} onClick={onFind}>
      <Icon name="search" />
    </button>
  );
  return (
    <header ref={header} className="cc-header" data-compact={compact ? "true" : undefined}>
      <div ref={full} className="cc-header-full" aria-hidden={compact ? "true" : undefined} inert={compact}>
        <button type="button" data-key="chip:workspace" className="cc-workspace" title={`${shell.workspace.name}: ${shell.workspace.status}`} onClick={() => press({ label: t("web.nav.switch_workspace"), action: "workspace.pick" })}>
          <span className="cm-brand-mark" aria-hidden="true" />
          <span className="cc-workspace-name">{shell.workspace.name}</span>
          <Icon name="chevron-down" />
        </button>
        <nav aria-label={t("web.common.control_center_sections")} className="cc-tabbar">
          {overview ? <button type="button" data-key="nav:overview" className="cc-tab" data-active={overview.active ? "true" : undefined} aria-current={overview.active ? "page" : undefined} onClick={() => press({ label: overview.label, route: overview.route })}>{overview.label}</button> : null}
          {shell.nav.filter((g) => g.id !== "overview").map((g) => <Menu key={g.id} g={g} />)}
        </nav>
        <div className="cc-header-end">
          {search}
          {/* The hidden full form is only measured: it holds the chip's shape, never a second panel. */}
          {compact ? <ActivityTrigger activity={shell.activity} /> : <ActivityChip activity={shell.activity} route={route} />}
        </div>
      </div>
      {compact ? (
        <div className="cc-header-compact">
          <button ref={searchRef} type="button" data-key="nav-picker" className="cc-icon-button" aria-label={t("web.nav.pages")} title={t("web.nav.pages")} aria-expanded={finding} onClick={onFind}>
            <Icon name="menu" />
          </button>
          <span className="cc-header-title" aria-hidden="true">{title}</span>
          <ActivityChip activity={shell.activity} route={route} iconOnly />
        </div>
      ) : null}
    </header>
  );
}
