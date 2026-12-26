import { useId, useState } from "react";
import { Icon } from "@/components/app/icon";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { SidebarAction, SidebarRow } from "@/ui/presentation/sidebar-protocol";
import { press } from "./bridge";

// `data-focus` names a control across updates: a row that moves to another group is a new element and gets the focus back by it.

export function IconButton({ action, focus, className }: { action: SidebarAction; focus: string; className?: string }) {
  return (
    <button type="button" className={className ? `sb-icon ${className}` : "sb-icon"} data-focus={focus} title={action.label} aria-label={action.label} onClick={() => press(action.key)}>
      <Icon name={action.icon} />
    </button>
  );
}

export function Menu({ actions, label, focus, className, open, onOpenChange }: { actions: SidebarAction[]; label: string; focus: string; className?: string; open?: boolean; onOpenChange?: (open: boolean) => void }) {
  const firstDanger = actions.findIndex((a) => a.danger);
  return (
    <DropdownMenu modal={false} {...(open !== undefined ? { open } : {})} {...(onOpenChange ? { onOpenChange } : {})}>
      <DropdownMenuTrigger className={className ? `sb-icon ${className}` : "sb-icon"} data-focus={focus} title={label} aria-label={label}>
        <Icon name="ellipsis" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {actions.map((a, i) => (
          <span key={a.key} className="contents">
            {i === firstDanger && i > 0 ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem variant={a.danger ? "destructive" : "default"} onSelect={() => press(a.key)}>
              <Icon name={a.icon} />
              {a.label}
            </DropdownMenuItem>
          </span>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * One entry. The title is the row's button and its hit area covers the whole row; the other controls sit above it. The state
 * is written out (the glyph only repeats it), unless the row's own button already says it.
 */
export function Row({ row }: { row: SidebarRow }) {
  const [menu, setMenu] = useState(false);
  const subId = useId();
  const block = row.buttons.filter((b) => b.show === "block");
  const inline = row.buttons.filter((b) => b.show === "inline");
  const icons = row.buttons.filter((b) => b.show === "icon" || b.show === "hover");
  // A menu that only repeats what clicking the row does is left out (right-click has nothing more to offer either).
  const actions = row.menu.length > 1 ? row.menu : [];
  return (
    <li className={`sb-row sb-${row.kind}`} data-tone={row.tone} onContextMenu={(e) => { e.preventDefault(); if (actions.length > 0) setMenu(true); }}>
      {row.kind === "item" ? <Icon name={row.icon} className="sb-glyph" /> : row.lead !== undefined ? <Icon name={row.lead} className="sb-lead" /> : null}
      <div className="sb-text">
        <button type="button" className="sb-title" data-focus={`${row.id}/open`} title={row.tooltip} aria-describedby={subId} onClick={() => press(row.open)}>{row.title}</button>
        <div className="sb-line">
          <span id={subId} className={row.quiet ? "sr-only" : "sb-sub"}>
            {row.kind !== "item" && !row.quiet && row.tone !== "neutral" ? <Icon name={row.icon} className="sb-state" /> : null}
            <span className="sb-status">{row.status}</span>
            {row.meta ? <span className="sb-meta">{row.meta}</span> : null}
          </span>
          {inline.map((b, i) => (
            <button key={b.key} type="button" className="sb-inline" data-focus={`${row.id}/inline${i}`} title={b.label} onClick={() => press(b.key)}>{b.label}</button>
          ))}
        </div>
      </div>
      <div className="sb-trail">
        {icons.map((b, i) => <IconButton key={b.key} action={b} focus={`${row.id}/button${i}`} {...(b.show === "hover" ? { className: "sb-quiet" } : {})} />)}
        {actions.length > 0 ? <Menu actions={actions} label={row.menuLabel} focus={`${row.id}/menu`} className="sb-quiet" open={menu} onOpenChange={setMenu} /> : null}
      </div>
      {block.length > 0 ? (
        <div className="sb-block">
          {block.map((b, i) => (
            <button key={b.key} type="button" className={i === 0 ? "sb-btn sb-btn-primary" : "sb-btn"} data-focus={`${row.id}/block${i}`} onClick={() => press(b.key)}>
              {b.label}
            </button>
          ))}
        </div>
      ) : null}
    </li>
  );
}
