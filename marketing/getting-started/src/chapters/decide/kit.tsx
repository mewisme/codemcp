import type { CSSProperties } from "react";
import { color, font, span } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";

export const paper: CSSProperties = { background: color.paper, borderRadius: 18, boxShadow: "0 0 0 1px rgb(36 31 27 / 0.1), 0 2px 5px rgb(36 31 27 / 0.05), 0 26px 54px -28px rgb(80 56 36 / 0.42)" };

export const PERMISSIONS = [
  { name: "Read", icon: "eye" }, { name: "Write", icon: "edit" }, { name: "Execute", icon: "terminal" }, { name: "Network", icon: "globe" }, { name: "Control", icon: "settings" },
] as const;

/** What happens to a request: it runs, it asks you, or it is refused. */
export type Verdict = "runs" | "asks" | "no";
export const VERDICT: Record<Verdict, { icon: string; tone: "green" | "clay" | "red"; word: string }> = {
  runs: { icon: "check", tone: "green", word: "Runs" }, asks: { icon: "account", tone: "clay", word: "Asks you" }, no: { icon: "close", tone: "red", word: "Refused" },
};
export const Dot = ({ v, size = 44, p = 1, muted }: { v: Verdict; size?: number; p?: number; muted?: boolean }) => (
  <span style={{ width: size, height: size, flex: "none", borderRadius: size, display: "grid", placeItems: "center", transform: `scale(${p})`, background: muted ? "transparent" : color[VERDICT[v].tone], boxShadow: muted ? "inset 0 0 0 2.5px #A89E92" : undefined }}>
    <Icon name={VERDICT[v].icon} size={size * 0.58} color={muted ? "#8B8177" : "#fff"} />
  </span>
);

/** A verdict in words that comes and goes. */
export const Verdicts = ({ x, y, w, at, until, v, left, children }: { left?: boolean; x: number; y: number; w: number; at: number; until?: number; v: Verdict; children: string }) => {
  const o = span(useT(), at, until);
  return o <= 0 ? null : (
    <div style={{ position: "absolute", left: x, top: y + (1 - o) * 10, width: w, opacity: o, display: "flex", justifyContent: left ? "flex-start" : "center", alignItems: "center", gap: 10, font: `600 ${left ? 30 : 27}px/38px ${font.ui}`, color: color[VERDICT[v].tone], whiteSpace: "nowrap" }}><Icon name={VERDICT[v].icon} size={26} />{children}</div>
  );
};
