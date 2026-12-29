import type { ReactNode } from "react";
import { font, themes, type ThemeName } from "../../lib/design";
import { useTouch } from "../../ui/pointer";
import { Icon } from "../../ui/Icon";
import { Monogram } from "./Monogram";
import { Status } from "./kit";

const MENU = [["plug", "Connections"], ["key", "Authentication"], ["shield", "Permissions"]] as const;

/**
 * The Control Center tab: header with its menus, one page, an optional dialog on top. `menu` opens the Access menu; `scroll` moves the page up.
 * Anchors: `cc-workspace`, `cc-overview`, `cc-access`, `cc-ready`, and in the menu `menu-connections`, `menu-authentication`, `menu-permissions`.
 */
export const ControlCenter = ({ theme, workspace = "task-board", section = "access", menu = false, scroll = 0, dialog, children }: {
  theme: ThemeName; workspace?: string; section?: "overview" | "access"; menu?: boolean; scroll?: number; dialog?: ReactNode; children: ReactNode;
}) => {
  const c = themes[theme];
  return (
    <div style={{ position: "absolute", inset: 0, overflow: "hidden", background: c.bg, color: c.text }}>
      <div style={{ position: "absolute", left: 0, right: 0, top: 48, bottom: 0, overflow: "hidden" }}>
        <div style={{ padding: "18px 34px 30px", transform: `translateY(${-scroll}px)` }}>{children}</div>
      </div>
      <div style={{ position: "absolute", left: 0, right: 0, top: 0, height: 48, boxSizing: "border-box", padding: "0 26px 0 20px", display: "flex", alignItems: "center", background: c.bg, borderBottom: `1px solid ${c.line}`, font: `500 13px/18px ${font.ui}` }}>
        <span style={{ display: "flex", alignItems: "center", gap: 8, marginRight: 22 }}><Monogram size={20} color={c.accent} /><span data-a="cc-workspace" style={{ fontWeight: 600 }}>{workspace}</span><Icon name="chevron-down" size={13} color={c.text3} /></span>
        <Item theme={theme} a="cc-overview" label="Overview" on={section === "overview"} />
        <Item theme={theme} label="Work" more />
        <Item theme={theme} a="cc-access" label="Access" on={section === "access"} more />
        <Item theme={theme} label="Integrations" more />
        <Item theme={theme} label="System" more />
        <span style={{ flex: 1 }} /><Icon name="search" size={16} color={c.text2} /><span style={{ width: 18 }} />
        <Status a="cc-ready" theme={theme} tone="ok" icon="pass" label="Ready" />
      </div>
      {menu && (
        <div style={{ position: "absolute", left: 275, top: 43, width: 190, padding: 5, borderRadius: 9, background: c.elevated, boxShadow: `0 0 0 1px ${c.lineStrong}, 0 14px 34px -10px rgb(0 0 0 / 0.4)` }}>
          {MENU.map(([icon, label]) => <MenuItem key={label} theme={theme} icon={icon} label={label} />)}
        </div>
      )}
      {dialog}
    </div>
  );
};

const Item = ({ theme, a, label, on = false, more }: { theme: ThemeName; a?: string; label: string; on?: boolean; more?: boolean }) => {
  const c = themes[theme], { hover } = useTouch(a);
  return (
    <span data-a={a} style={{ height: 48, boxSizing: "border-box", display: "flex", alignItems: "center", gap: 4, padding: "0 11px", borderBottom: `2px solid ${on ? c.accent : "transparent"}`, fontWeight: on ? 620 : 500, color: on || hover ? c.text : c.text2 }}>
      {label}{more && <Icon name="chevron-down" size={13} color={c.text3} />}
    </span>
  );
};

const MenuItem = ({ theme, icon, label }: { theme: ThemeName; icon: string; label: string }) => {
  const c = themes[theme], a = `menu-${label.toLowerCase()}`, { hover } = useTouch(a);
  return <div data-a={a} style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 9px", borderRadius: 6, font: `500 13px/20px ${font.ui}`, background: hover ? c.selection : undefined }}><Icon name={icon} size={15} color={c.text2} />{label}</div>;
};
