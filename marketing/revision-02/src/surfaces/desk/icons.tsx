import codicon from "@vscode/codicons/dist/codicon.ttf";
import { loadFont } from "@remotion/fonts";
import type { CSSProperties } from "react";
import { staticFile } from "remotion";

void loadFont({ family: "codicon", url: codicon });

/** Code points of dist/codicon.csv. */
const CODICONS = {
  add: 0xea60,
  "arrow-up": 0xeaa1,
  check: 0xeab2,
  "chevron-down": 0xeab4,
  "chevron-right": 0xeab6,
  "circle-filled": 0xea71,
  clock: 0xec75,
  close: 0xea76,
  "debug-alt": 0xeb91,
  error: 0xea87,
  extensions: 0xeae6,
  "file-code": 0xeae9,
  files: 0xeaf0,
  "git-branch": 0xea68,
  "git-commit": 0xeafc,
  info: 0xea74,
  json: 0xea8b,
  "layout-panel": 0xebf2,
  "layout-panel-off": 0xec01,
  "layout-sidebar-left": 0xebf3,
  "layout-sidebar-right-off": 0xec00,
  loading: 0xeb19,
  plug: 0xeb2d,
  search: 0xea6d,
  "source-control": 0xea68,
  terminal: 0xea85,
  trash: 0xea81,
  warning: 0xea6c,
} as const;

export type IconName = keyof typeof CODICONS;

/** One glyph of the VS Code icon font. `turn` rotates it, for spinners. */
export function Icon({ name, size = 24, turn, style }: { name: IconName; size?: number; turn?: number; style?: CSSProperties }) {
  return (
    <span style={{ fontFamily: "codicon", fontSize: size, lineHeight: `${size}px`, width: size, height: size, flex: "none", display: "inline-block", textAlign: "center", transform: turn === undefined ? undefined : `rotate(${turn}deg)`, ...style }}>
      {String.fromCodePoint(CODICONS[name])}
    </span>
  );
}

/** The activity bar file of assets/branding, tinted by the workbench as VS Code does it. */
export function Brand({ size, color }: { size: number; color: string }) {
  const mask = `url(${staticFile("brand/codemcp-activitybar.svg")}) center / contain no-repeat`;
  return <span style={{ width: size, height: size, flex: "none", display: "inline-block", background: color, mask, WebkitMask: mask }} />;
}
