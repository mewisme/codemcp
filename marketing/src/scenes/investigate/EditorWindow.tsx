/** A VS Code-like window in world coordinates: explorer, tabs, the file, peek references, test results, status bar. */
import type { ReactNode } from "react";
import { lerp, springAt, tween, ease } from "../../design/motion.ts";
import { color, font, shadow } from "../../design/tokens.ts";
import { FAILURE, FILE, TEST_FILE, TEST_NAME } from "../../story.ts";
import { Code, Icon, type CodeLine } from "../../ui/kit.tsx";
import { CHAR, CHARGE, CODE_SIZE, GATEWAY, GUTTER, ROW } from "./content.ts";
import { ATTEMPTS, DIAG, DIVE, DOCK, IGNITE, OUTPUT, PANEL, REFS, TEST } from "./timing.ts";

export const WIN = { x: 540, y: 140, w: 1320, h: 860 };
const TITLE = 44;
const ACTIVITY = 52;
const SIDEBAR = 216;
const TABS = 44;
const CRUMBS = 30;
const STATUS = 30;
/** World position of the editor's text area. */
export const EDITOR = { x: WIN.x + ACTIVITY + SIDEBAR, y: WIN.y + TITLE + TABS + CRUMBS + 8, w: WIN.w - ACTIVITY - SIDEBAR };
export const TEXT_X = EDITOR.x + GUTTER;
/** Vertical centre of the visual row `row` (0 is the file's first line). */
export const rowY = (row: number): number => EDITOR.y + row * ROW + ROW / 2;

/** Column range of the bug on line 6. */
export const BUG = { col: CHARGE[5]!.text.indexOf("randomUUID"), len: "randomUUID()".length };

function TreeRow({ depth, icon, label, active, dirty }: { depth: number; icon: "folder-opened" | "file-code" | "beaker"; label: string; active?: boolean; dirty?: boolean }) {
  return (
    <div style={{ height: 32, display: "flex", alignItems: "center", gap: 8, paddingLeft: 16 + depth * 18, paddingRight: 12, background: active ? "rgba(217,119,87,0.14)" : undefined, color: active ? color.text : color.text2, fontSize: 18 }}>
      <Icon name={icon} size={18} style={{ color: icon === "folder-opened" ? color.text3 : color.info }} />
      <span style={{ flex: 1 }}>{label}</span>
      {dirty && <span style={{ width: 9, height: 9, borderRadius: 9, background: color.text2 }} />}
    </div>
  );
}

function Tab({ label, active, dirty }: { label: string; active: boolean; dirty?: boolean }) {
  return (
    <div style={{ height: TABS, display: "flex", alignItems: "center", gap: 10, padding: "0 18px", fontSize: 18, background: active ? color.bg : "transparent", color: active ? color.text : color.text3, boxShadow: active ? `inset 0 2px 0 ${color.accent}` : undefined, borderRight: `1px solid ${color.line}` }}>
      <Icon name="file-code" size={17} style={{ color: color.info }} />
      {label}
      {dirty ? <span style={{ width: 10, height: 10, borderRadius: 10, background: color.text }} /> : <Icon name="close" size={15} style={{ opacity: 0.5 }} />}
    </div>
  );
}

/** A tinted box behind `len` characters of a code row. */
function Mark({ row, col, len, opacity, children }: { row: number; col: number; len: number; opacity: number; children?: ReactNode }) {
  return (
    <div style={{ position: "absolute", left: GUTTER + col * CHAR - 3, top: row * ROW + 3, width: len * CHAR + 6, height: ROW - 6, borderRadius: 4, background: "rgba(217,119,87,0.28)", boxShadow: `0 0 0 1.5px ${color.accent}`, opacity }}>
      {children}
    </div>
  );
}

function ChargeFile({ f }: { f: number }) {
  const focus = tween(f, DIVE + 8, 44, 0, 1, ease.soft);
  const refs = tween(f, REFS + 8, 12) * (1 - tween(f, TEST - 8, 16));
  const ignite = tween(f, IGNITE, 10);
  const flash = f < IGNITE ? 0 : Math.max(0, 1 - (f - IGNITE) / 46);
  const lines: CodeLine[] = CHARGE.map((l) => ({
    ...l,
    mark: l.n === 6 && f >= IGNITE ? "hit" : undefined,
    strength: ignite,
    opacity: l.n === 6 ? 1 : lerp(1, 0.2, focus),
  }));
  return (
    <div style={{ position: "relative" }}>
      <Code lines={lines} size={CODE_SIZE} />
      {refs > 0 && <Mark row={3} col={CHARGE[3]!.text.indexOf("chargeOrder")} len={11} opacity={refs} />}
      {f >= IGNITE && (
        <Mark row={5} col={BUG.col} len={BUG.len} opacity={ignite}>
          <div style={{ position: "absolute", inset: 0, borderRadius: 4, boxShadow: `0 0 ${14 + 34 * flash}px ${color.accent}`, background: `rgba(255,190,160,${0.5 * flash})` }} />
        </Mark>
      )}
    </div>
  );
}

/** The retry path: from the catch block back up to the line that makes a new key. World coordinates. */
export function RetryLoop({ f }: { f: number }) {
  if (f < ATTEMPTS[0] - 16) return null;
  const draw = tween(f, ATTEMPTS[0] - 16, 30, 0, 1, ease.swift);
  const from = rowY(9);
  const to = rowY(5);
  const x = TEXT_X + 3 * CHAR;
  const bend = TEXT_X - 3 * CHAR;
  const d = `M ${x} ${from} C ${bend} ${from}, ${bend - 14} ${to}, ${x} ${to}`;
  const pulse = ((f - ATTEMPTS[0] + 16) % 32) / 32;
  return (
    <svg width={1} height={1} style={{ position: "absolute", left: 0, top: 0, overflow: "visible" }}>
      <path d={d} pathLength={1} fill="none" stroke={color.accent} strokeWidth={2.5} strokeLinecap="round" strokeDasharray={`${draw} 2`} />
      {draw >= 1 && <path d={d} pathLength={1} fill="none" stroke="#fff1ea" strokeWidth={3.5} strokeLinecap="round" strokeDasharray="0.12 2" strokeDashoffset={-pulse} />}
      {draw > 0.95 && <path d={`M ${x - 9} ${to - 7} L ${x + 2} ${to} L ${x - 9} ${to + 7}`} fill="none" stroke={color.accent} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}

function Peek({ f }: { f: number }) {
  const open = springAt(f, REFS + 12, "snappy") * (1 - tween(f, TEST - 6, 18, 0, 1, ease.exit));
  if (open <= 0.001) return null;
  return (
    <div style={{ position: "absolute", left: 40, right: 40, top: 14 * ROW + 18, height: 122, borderRadius: 10, background: color.surface1, boxShadow: `0 0 0 1px ${color.lineStrong}`, borderTop: `2px solid ${color.accent}`, overflow: "hidden", opacity: Math.min(1, open), transform: `translateY(${(1 - open) * 16}px)` }}>
      <div style={{ padding: "8px 16px", fontSize: 18, color: color.text2, display: "flex", gap: 10, alignItems: "center" }}>
        <Icon name="references" size={18} style={{ color: color.accent }} />
        <span style={{ fontWeight: 700, color: color.text }}>References</span>
        {TEST_FILE}
      </div>
      <Code size={18} lines={[{ n: 3, text: 'import { chargeOrder } from "../src/payments/charge.ts";' }, { n: 22, text: '  await chargeOrder(gateway, { id: "A1042", total: 4900, currency: "USD" });', mark: "hit" }]} />
    </div>
  );
}

function TestResults({ f }: { f: number }) {
  const rise = tween(f, PANEL, 30, 0, 1, ease.settle);
  if (rise <= 0) return null;
  const line = (i: 0 | 1 | 2) => ({ opacity: tween(f, OUTPUT[i], 8), transform: `translateX(${(1 - tween(f, OUTPUT[i], 16)) * -14}px)` });
  return (
    <div style={{ position: "absolute", left: EDITOR.x - WIN.x, right: 0, bottom: STATUS, height: 244, background: color.ink, borderTop: `1px solid ${color.lineStrong}`, transform: `translateY(${(1 - rise) * 280}px)`, padding: "0 22px" }}>
      <div style={{ height: 42, display: "flex", alignItems: "center", gap: 28, fontSize: 18, fontWeight: 700, letterSpacing: "0.04em", color: color.text3 }}>
        <span>PROBLEMS</span>
        <span>OUTPUT</span>
        <span>TERMINAL</span>
        <span style={{ color: color.text, height: 42, lineHeight: "42px", boxShadow: `inset 0 -2px 0 ${color.accent}` }}>TEST RESULTS</span>
      </div>
      <div style={{ fontFamily: font.mono, whiteSpace: "pre", paddingTop: 16 }}>
        <div style={{ ...line(0), fontSize: 26, color: color.danger, fontWeight: 600 }}>✖ {TEST_NAME}</div>
        <div style={{ ...line(1), fontSize: 40, color: color.text, fontWeight: 700, marginTop: 20, marginLeft: 32 }}>{FAILURE}</div>
        <div style={{ ...line(2), fontSize: 20, color: color.text3, marginTop: 20 }}>tests 1 · pass 0 · <span style={{ color: color.danger }}>fail 1</span></div>
      </div>
    </div>
  );
}

/** `landed` swaps the open file from the gateway interface to the chosen file. */
export function EditorWindow({ f }: { f: number }) {
  const landed = tween(f, DOCK + 14, 14, 0, 1, ease.soft);
  const onCharge = landed > 0.5;
  const checked = tween(f, DIAG + 14, 10) * (1 - tween(f, DIAG + 50, 30));
  return (
    <div style={{ position: "absolute", left: WIN.x, top: WIN.y, width: WIN.w, height: WIN.h, borderRadius: 16, overflow: "hidden", background: color.bg, boxShadow: shadow.window, fontFamily: font.sans, color: color.text }}>
      <div style={{ height: TITLE, display: "flex", alignItems: "center", gap: 10, padding: "0 18px", background: color.surface1, borderBottom: `1px solid ${color.line}` }}>
        {[0, 1, 2].map((i) => <span key={i} style={{ width: 12, height: 12, borderRadius: 6, background: "rgba(236,234,225,0.16)" }} />)}
        <div style={{ flex: 1, textAlign: "center", fontSize: 18, color: color.text3, marginRight: 56 }}>checkout — Visual Studio Code</div>
      </div>
      <div style={{ position: "absolute", left: 0, top: TITLE, bottom: STATUS, width: ACTIVITY, background: color.surface1, borderRight: `1px solid ${color.line}`, display: "flex", flexDirection: "column", alignItems: "center", gap: 26, paddingTop: 18, color: color.text3 }}>
        {(["files", "search", "git-branch", "beaker", "extensions"] as const).map((name, i) => <Icon key={name} name={name} size={26} style={{ color: i === 0 ? color.text : undefined }} />)}
      </div>
      <div style={{ position: "absolute", left: ACTIVITY, top: TITLE, bottom: STATUS, width: SIDEBAR, background: color.surface1, borderRight: `1px solid ${color.line}` }}>
        <div style={{ padding: "14px 16px 10px", fontSize: 18, fontWeight: 700, letterSpacing: "0.08em", color: color.text3 }}>CHECKOUT</div>
        <TreeRow depth={0} icon="folder-opened" label="src" />
        <TreeRow depth={1} icon="folder-opened" label="payments" />
        <TreeRow depth={2} icon="file-code" label="charge.ts" active={onCharge} dirty />
        <TreeRow depth={2} icon="file-code" label="gateway.ts" active={!onCharge} />
        <TreeRow depth={0} icon="folder-opened" label="test" />
        <TreeRow depth={1} icon="beaker" label="charge.test.ts" />
      </div>
      <div style={{ position: "absolute", left: ACTIVITY + SIDEBAR, right: 0, top: TITLE, height: TABS, display: "flex", background: color.surface1 }}>
        <Tab label="gateway.ts" active={!onCharge} />
        <Tab label="charge.ts" active={onCharge} dirty />
      </div>
      <div style={{ position: "absolute", left: ACTIVITY + SIDEBAR + 24, top: TITLE + TABS, height: CRUMBS, display: "flex", alignItems: "center", gap: 8, fontSize: 18, color: color.text3 }}>
        {(onCharge ? FILE : "src/payments/gateway.ts").split("/").join("  ›  ")}
      </div>
      <div style={{ position: "absolute", left: ACTIVITY + SIDEBAR, right: 0, top: EDITOR.y - WIN.y }}>
        {landed < 1 && (
          <div style={{ position: "absolute", left: 0, top: 0, right: 0, opacity: 1 - landed }}>
            <Code lines={GATEWAY} size={CODE_SIZE} />
          </div>
        )}
        {landed > 0 && (
          <div style={{ opacity: landed }}>
            <ChargeFile f={f} />
            <Peek f={f} />
          </div>
        )}
      </div>
      <TestResults f={f} />
      <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: STATUS, display: "flex", alignItems: "center", gap: 18, padding: "0 16px", background: color.surface2, borderTop: `1px solid ${color.line}`, fontSize: 18, color: color.text2 }}>
        <Icon name="git-branch" size={17} />
        main
        <span style={{ display: "flex", alignItems: "center", gap: 8, padding: "0 8px", borderRadius: 5, boxShadow: `0 0 0 ${1.5 * checked}px ${color.accent}`, background: `rgba(217,119,87,${0.3 * checked})` }}>
          <Icon name="error" size={17} />0
          <Icon name="warning" size={17} />0
        </span>
        <span style={{ flex: 1 }} />
        <span>TypeScript</span>
      </div>
    </div>
  );
}
