import type { ReactNode } from "react";
import { font, ramp, themes, type ThemeName } from "../../lib/design";
import { Icon } from "../../ui/Icon";
import { Mark } from "../../ui/Mark";
import { useTouch } from "../../ui/pointer";
import { Blue, FileIcon } from "./SideBars";
import { Button, Checkbox } from "./controls";

export type Activity = "explorer" | "search" | "scm" | "debug" | "extensions" | "codemcp";
const ICONS: Record<Exclude<Activity, "codemcp">, string> = { explorer: "files", search: "search", scm: "source-control", debug: "debug-alt", extensions: "extensions" };

/** An editor tab. `page` is a CodeMCP page, otherwise the label names a file. */
export interface EditorTab { label: string; page?: "codemcp" | "extension"; change?: "M" | "U"; active?: boolean }

const ActivityIcon = ({ id, active, badge, theme }: { id: Activity; active: boolean; badge?: number; theme: ThemeName }) => {
  const c = themes[theme];
  const a = `activity.${id}`;
  const { hover } = useTouch(a);
  const tone = active || hover ? c.text : c.text3;
  return (
    <span data-a={a} style={{ position: "relative", display: "grid", placeItems: "center", width: 48, height: 44, color: tone, boxShadow: active ? `inset 2px 0 ${c.accent}` : undefined }}>
      {id === "codemcp" ? <Mark size={28} fill={tone} /> : <Icon name={ICONS[id]} size={23} />}
      {badge ? <span style={{ position: "absolute", right: 7, bottom: 5, minWidth: 16, height: 16, borderRadius: 8, background: c.info, color: theme === "light" ? "#fff" : "#1C1C1C", font: `700 10px/16px ${font.ui}`, textAlign: "center" }}>{badge}</span> : null}
    </span>
  );
};

const Tab = ({ tab, theme }: { tab: EditorTab; theme: ThemeName }) => {
  const c = themes[theme];
  const a = `tab.${tab.label}`;
  const { hover } = useTouch(a);
  return (
    <span data-a={a} style={{
      display: "flex", alignItems: "center", gap: 7, height: 35, padding: "0 12px", font: `500 13px/1 ${font.ui}`, whiteSpace: "nowrap", borderRight: `1px solid ${c.line}`,
      color: tab.change === "U" ? c.success : tab.change === "M" ? c.warning : tab.active ? c.text : c.text3, background: tab.active ? c.editor : hover ? c.raised : undefined, boxShadow: tab.active ? `inset 0 2px ${c.accent}` : undefined,
    }}>
      {tab.page === "codemcp" ? <Mark size={18} fill={tab.active ? c.accent : c.text3} /> : tab.page === "extension" ? <Icon name="extensions" size={14} /> : <FileIcon path={tab.label} theme={theme} />}
      {tab.label}{tab.change && <span style={{ fontWeight: 600 }}>{tab.change}</span>}
      <Icon name="close" size={13} color={tab.active || hover ? c.text2 : "transparent"} />
    </span>
  );
};

/**
 * The whole VS Code window; fills its parent, made for 1280 x 760. `children` is the editor area, `panel` the terminal below it.
 * `codemcp` is CodeMCP's word in the status bar; without it the extension is not installed. `branch={false}`: no project is open. `restricted`: the folder is not trusted yet.
 * Anchors: `activity.*`, `sidebar`, `tab.<label>`, `editor`, `panel`, `status.remote`, `status.branch`, `status.codemcp`, `status.restricted`.
 */
export const VSCode = ({ theme, folder, activity, side, sideWidth = 252, tabs = [], crumbs, children, panel, panelHeight = 290, codemcp, remote, branch = true, changes = 0, restricted, dialog }: {
  theme: ThemeName; folder: string; activity: Activity; side?: ReactNode; sideWidth?: number; tabs?: EditorTab[]; crumbs?: string[]; children?: ReactNode; panel?: ReactNode; panelHeight?: number;
  codemcp?: "active here" | "no active workspace" | "inactive"; remote?: string; branch?: boolean; changes?: number; restricted?: boolean; dialog?: ReactNode;
}) => {
  const c = themes[theme];
  const status = useTouch("status.codemcp");
  return (
    <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", background: c.chrome, color: c.text, overflow: "hidden" }}>
      <div style={{ display: "flex", alignItems: "center", height: 34, flex: "none", padding: "0 14px", borderBottom: `1px solid ${c.line}`, font: `500 13px/1 ${font.ui}`, color: c.text2 }}>
        <span style={{ flex: 1 }} /><span data-a="title">{folder}{remote ? ` [${remote}]` : ""}</span>
        <span style={{ flex: 1, display: "flex", justifyContent: "flex-end", gap: 18, color: c.text3 }}>{["chrome-minimize", "chrome-maximize", "chrome-close"].map((x) => <Icon key={x} name={x} size={14} />)}</span>
      </div>
      <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
        <div style={{ width: 48, flex: "none", display: "flex", flexDirection: "column", borderRight: `1px solid ${c.line}`, color: c.text3 }}>
          {(["explorer", "search", "scm", "debug", "extensions"] as const).map((id) => <ActivityIcon key={id} id={id} active={id === activity} badge={id === "scm" ? changes : 0} theme={theme} />)}
          {codemcp && <ActivityIcon id="codemcp" active={activity === "codemcp"} theme={theme} />}
          <span style={{ marginTop: "auto", display: "grid", placeItems: "center", height: 88 }}><Icon name="account" size={22} /><Icon name="settings-gear" size={22} /></span>
        </div>
        {side && <div data-a="sidebar" style={{ position: "relative", width: sideWidth, flex: "none", borderRight: `1px solid ${c.line}`, background: c.chrome, overflow: "hidden" }}>{side}</div>}
        <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", background: c.editor }}>
          {tabs.length > 0 && <div style={{ display: "flex", height: 35, flex: "none", background: c.chrome, boxShadow: `inset 0 -1px ${c.line}` }}>{tabs.map((tab) => <Tab key={tab.label} tab={tab} theme={theme} />)}</div>}
          {crumbs && <div style={{ display: "flex", alignItems: "center", gap: 5, height: 24, flex: "none", padding: "0 18px", font: `450 12.5px/1 ${font.ui}`, color: c.text3 }}>{crumbs.map((x, i) => <span key={x} style={{ display: "flex", alignItems: "center", gap: 5 }}>{i > 0 && <Icon name="chevron-right" size={12} />}{x}</span>)}</div>}
          <div data-a="editor" style={{ position: "relative", flex: 1, minHeight: 0, overflow: "hidden" }}>{children}</div>
          {panel && <div data-a="panel" style={{ position: "relative", height: panelHeight, flex: "none", overflow: "hidden" }}>{panel}</div>}
        </div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 16, height: 24, flex: "none", paddingRight: 14, borderTop: `1px solid ${c.line}`, font: `500 12.5px/1 ${font.ui}`, color: c.text2 }}>
        <span data-a="status.remote" style={{ display: "flex", alignItems: "center", gap: 5, height: 24, padding: "0 10px", ...(remote ? { background: c.info, color: theme === "light" ? "#fff" : "#1C1C1C" } : {}) }}><Icon name="remote" size={14} />{remote}</span>
        {restricted && <span data-a="status.restricted" style={{ display: "flex", alignItems: "center", gap: 5, color: c.warning }}><Icon name="shield" size={14} />Restricted Mode</span>}
        {branch && <span data-a="status.branch" style={{ display: "flex", alignItems: "center", gap: 5 }}><Icon name="git-branch" size={14} />main{changes > 0 ? "*" : ""}</span>}
        {codemcp && <span data-a="status.codemcp" style={{ display: "flex", alignItems: "center", gap: 5, height: 24, padding: "0 6px", color: codemcp === "active here" ? c.text : undefined, background: status.hover ? c.raised : undefined }}><Mark size={16} fill={codemcp === "active here" ? c.accent : c.text3} />CodeMCP: {codemcp}</span>}
        <span style={{ marginLeft: "auto", display: "flex" }}><Icon name="bell" size={14} /></span>
      </div>
      {dialog}
    </div>
  );
};

export interface DialogButton { a: string; label: string; main?: boolean; /** A second line inside the button. */ detail?: string; focus?: boolean }
/** `p` of a dialog that opens at film frame `open` and closes at `close`: even both ways, so that the dimmed window never flashes. */
export const dialogP = (t: number, open: number, close = 1e9): number => {
  const even = (x: number) => x * x * (3 - 2 * x);
  return Math.min(ramp(t, open, open + 15, 0, 1, even), 1 - ramp(t, close, close + 14, 0, 1, even));
};

/**
 * VS Code's own modal dialog over the dimmed window; `p` from 0 to 1 opens it, see `dialogP`. Anchors: `dialog`, `dialog.title`, `dialog.check` and the buttons' names.
 * Buttons with a `detail` stand below each other, as in the trust question.
 */
export const ModalDialog = ({ title, body, icon = "info", check, checked = false, buttons, p = 1, width = 500, theme }: {
  title: string; body: ReactNode; icon?: string; check?: string; checked?: boolean; buttons: DialogButton[]; p?: number; width?: number; theme: ThemeName;
}) => {
  const c = themes[theme];
  if (p <= 0) return null;
  const tall = buttons.some((b) => b.detail);
  return (
    <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", background: `rgb(20 18 16 / ${0.42 * p})` }}>
      <div data-a="dialog" style={{ width, boxSizing: "border-box", padding: "20px 22px", borderRadius: 10, background: c.elevated, color: c.text, font: `450 13.5px/20px ${font.ui}`, opacity: p, transform: `translateY(${(1 - p) * 10}px)`, boxShadow: `0 0 0 1px ${c.lineStrong}, 0 24px 60px -16px rgb(0 0 0 / 0.5)` }}>
        <div style={{ display: "flex", gap: 14 }}>
          <Icon name={icon} size={24} color={icon === "warning" ? c.warning : c.info} />
          <div style={{ flex: 1 }}>
            <div data-a="dialog.title" style={{ font: `650 16px/24px ${font.ui}`, marginBottom: 9 }}>{title}</div>
            <div style={{ display: "grid", gap: 9, color: c.text2 }}>{body}</div>
            {check && <div style={{ marginTop: 13 }}><Checkbox a="dialog.check" on={checked} label={check} theme={theme} /></div>}
          </div>
        </div>
        <div style={{ display: tall ? "grid" : "flex", justifyContent: tall ? undefined : "flex-end", gap: 9, marginTop: 18 }}>
          {buttons.map((b) => (tall ? <TallButton key={b.a} b={b} theme={theme} /> : b.main ? <Blue key={b.a} a={b.a} label={b.label} focus={b.focus} theme={theme} /> : <Button key={b.a} a={b.a} label={b.label} focus={b.focus} theme={theme} />))}
        </div>
      </div>
    </div>
  );
};
const TallButton = ({ b, theme }: { b: DialogButton; theme: ThemeName }) => {
  const c = themes[theme];
  const touch = useTouch(b.a);
  const blue = theme === "light" ? "#1F5FA8" : "#2A6FBD";
  return (
    <span data-a={b.a} style={{ display: "grid", justifyItems: "center", padding: "8px 14px 9px", borderRadius: 6, background: b.main ? (touch.hover ? "#17497F" : blue) : touch.hover ? c.raised : c.surface, color: b.main ? "#fff" : c.text, boxShadow: b.main ? undefined : `inset 0 0 0 1px ${c.lineStrong}`, transform: touch.down ? "scale(0.98)" : undefined }}>
      <b style={{ font: `600 14px/20px ${font.ui}` }}>{b.label}</b><span style={{ font: `450 12.5px/17px ${font.ui}`, opacity: 0.85 }}>{b.detail}</span>
    </span>
  );
};
