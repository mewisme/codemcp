/** VS Code with the demo project open: the developer's own window, 1728 x 1080, light theme. */
import type { ReactNode } from "react";
import { T } from "../lib/timeline.ts";
import { font } from "../lib/tokens.ts";
import { caretLabel, ChargeFile, inDiff, PlaceOrderFile } from "./desk/CodePane.tsx";
import { Brand, Icon, type IconName } from "./desk/icons.tsx";
import { inSourceControl, SideBar } from "./desk/SideBar.tsx";
import { panelHeight, Terminal } from "./desk/Terminal.tsx";
import { ui } from "./desk/theme.ts";

const TITLE = 54;
const ACTIVITY = 72;
const SIDE = 372;
const TABS = 56;
const CRUMBS = 42;
const STATUS = 46;

function TitleBar() {
  return (
    <div style={{ height: TITLE, display: "flex", alignItems: "center", justifyContent: "center", position: "relative", background: ui.chrome, borderBottom: `1.5px solid ${ui.line}`, boxSizing: "border-box" }}>
      <div style={{ width: 560, height: 36, border: `1.5px solid ${ui.line}`, borderRadius: 8, background: ui.paper, display: "flex", alignItems: "center", justifyContent: "center", gap: 10, fontSize: 21, color: ui.text, boxSizing: "border-box" }}>
        <Icon name="search" size={20} style={{ color: ui.soft }} />
        checkout
      </div>
      <div style={{ position: "absolute", right: 28, display: "flex", gap: 18, color: ui.soft }}>
        <Icon name="layout-sidebar-left" size={23} />
        <Icon name="layout-panel" size={23} />
        <Icon name="layout-sidebar-right-off" size={23} />
      </div>
    </div>
  );
}

function Activity({ active, badge, children }: { active?: boolean; badge?: number; children: ReactNode }) {
  return (
    <div style={{ position: "relative", height: 70, display: "flex", alignItems: "center", justifyContent: "center", color: active ? ui.ink : ui.faint, boxShadow: active ? `inset 4px 0 0 ${ui.clay}` : undefined }}>
      {children}
      {badge !== undefined && <span style={{ position: "absolute", right: 9, bottom: 9, minWidth: 25, height: 25, borderRadius: 13, background: ui.clay, color: "#fff", fontSize: 19, fontWeight: 600, lineHeight: "25px", textAlign: "center" }}>{badge}</span>}
    </div>
  );
}

function ActivityBar({ f }: { f: number }) {
  const scm = inSourceControl(f);
  const changed = f >= T.diffLand && f < T.commitDone;
  return (
    <div style={{ width: ACTIVITY, background: ui.chrome, borderRight: `1.5px solid ${ui.line}`, boxSizing: "border-box", paddingTop: 6 }}>
      <Activity active={!scm} badge={1}><Icon name="files" size={34} /></Activity>
      <Activity><Icon name="search" size={34} /></Activity>
      <Activity active={scm} badge={changed ? 1 : undefined}><Icon name="source-control" size={34} /></Activity>
      <Activity><Icon name="debug-alt" size={34} /></Activity>
      <Activity><Icon name="extensions" size={34} /></Activity>
      <Activity><Brand size={38} color={ui.soft} /></Activity>
    </div>
  );
}

function Tab({ name, active, dirty, modified }: { name: string; active: boolean; dirty?: boolean; modified?: boolean }) {
  return (
    <div style={{ height: TABS, display: "flex", alignItems: "center", gap: 11, padding: "0 20px", fontSize: 22, color: modified ? ui.amber : active ? ui.ink : ui.soft, background: active ? ui.paper : ui.chrome, borderRight: `1.5px solid ${ui.line}`, boxShadow: active ? `inset 0 3px 0 ${ui.clay}` : `inset 0 -1.5px 0 ${ui.line}`, boxSizing: "border-box" }}>
      <Icon name="file-code" size={22} style={{ color: ui.clay, opacity: 0.85 }} />
      {name}
      {dirty ? <Icon name="circle-filled" size={17} style={{ width: 22, color: ui.ink }} /> : <Icon name="close" size={22} style={{ opacity: active ? 0.8 : 0 }} />}
    </div>
  );
}

function Tabs({ charge, changed, diff }: { charge: boolean; changed: boolean; diff: boolean }) {
  return (
    <div style={{ height: TABS, display: "flex", background: ui.chrome }}>
      <Tab name="order.ts" active={false} />
      <Tab name="place-order.ts" active={!charge} dirty />
      {charge && <Tab name={diff ? "charge.ts (Working Tree)" : "charge.ts"} active modified={changed} />}
      <div style={{ flex: 1, boxShadow: `inset 0 -1.5px 0 ${ui.line}` }} />
    </div>
  );
}

function Crumbs({ path }: { path: readonly string[] }) {
  return (
    <div style={{ height: CRUMBS, display: "flex", alignItems: "center", gap: 5, paddingLeft: 26, fontSize: 20, color: ui.soft }}>
      {path.map((part, i) => (
        <span key={part} style={{ display: "flex", alignItems: "center", gap: 5 }}>
          {i > 0 && <Icon name="chevron-right" size={20} style={{ color: ui.faint }} />}
          {part}
        </span>
      ))}
    </div>
  );
}

function Status({ icon, children }: { icon?: IconName; children: ReactNode }) {
  return <span style={{ display: "flex", alignItems: "center", gap: 7 }}>{icon && <Icon name={icon} size={21} />}{children}</span>;
}

function StatusBar({ f, charge }: { f: number; charge: boolean }) {
  const changed = f >= T.diffLand && f < T.commitDone;
  return (
    <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: STATUS, display: "flex", alignItems: "center", gap: 30, padding: "0 28px", background: ui.chrome, borderTop: `1.5px solid ${ui.line}`, boxSizing: "border-box", fontSize: 20, color: ui.text }}>
      <Status icon="git-branch">{changed ? "main*" : "main"}</Status>
      <Status icon="error">0<Icon name="warning" size={21} style={{ marginLeft: 6 }} />0</Status>
      <span style={{ display: "flex", alignItems: "center", gap: 9, color: ui.ink }}><Brand size={24} color={ui.ink} />CodeMCP: active here</span>
      <span style={{ flex: 1 }} />
      <span>{caretLabel(f, charge)}</span>
      <span>Spaces: 2</span>
      <span>UTF-8</span>
      <span>LF</span>
      <span>TypeScript</span>
    </div>
  );
}

export function Editor({ f }: { f: number }) {
  const charge = f >= T.fileOpen;
  const panel = panelHeight(f);
  return (
    <div style={{ position: "relative", width: 1728, height: 1080, overflow: "hidden", borderRadius: 22, background: ui.paper, fontFamily: font.ui, color: ui.ink }}>
      <TitleBar />
      <div style={{ position: "absolute", left: 0, right: 0, top: TITLE, bottom: STATUS, display: "flex" }}>
        <ActivityBar f={f} />
        <div style={{ position: "relative", width: SIDE, background: ui.chrome, borderRight: `1.5px solid ${ui.line}`, boxSizing: "border-box", whiteSpace: "nowrap" }}>
          <SideBar f={f} />
        </div>
        <div style={{ position: "relative", flex: 1, overflow: "hidden", background: ui.paper }}>
          <Tabs charge={charge} changed={f >= T.diffLand && f < T.commitDone} diff={inDiff(f)} />
          <Crumbs path={charge ? ["src", "payments", "charge.ts"] : ["src", "orders", "place-order.ts"]} />
          {charge ? <ChargeFile f={f} /> : <PlaceOrderFile f={f} />}
          {panel > 0 && <div style={{ position: "absolute", left: 0, right: 0, top: `calc(100% - ${panel}px)` }}><Terminal f={f} /></div>}
        </div>
      </div>
      <StatusBar f={f} charge={charge} />
    </div>
  );
}
