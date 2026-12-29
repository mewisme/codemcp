import { Easing, interpolate } from "remotion";

/** The film's own colours, from "Once". */
export const color = {
  bone: "#EFE9DD",
  boneDeep: "#E4DDD2",
  paper: "#FFFFFF",
  ink: "#241F1B",
  soft: "#6B6259",
  line: "#E4DDD2",
  lineStrong: "#CFC6B8",
  clay: "#C6613F",
  clayFill: "#A94626",
  green: "#2E7D4F",
  red: "#B3372B",
  dark: "#121110",
} as const;

/** What a colour means: `clay` travels, waits or needs a person; `green` came back or succeeded; `red` was refused or failed. */
export type Tone = "clay" | "green" | "red" | "ink";

/** Colours of the VS Code window and the CodeMCP pages, from the product's own tokens. */
export const themes = {
  light: {
    bg: "#FEFDF8", surface: "#F7F6F0", raised: "#EAE8E2", elevated: "#FFFFFF", text: "#1F1E1B", text2: "#57554E", text3: "#6B685F",
    line: "rgb(61 57 41 / 0.11)", lineStrong: "rgb(61 57 41 / 0.2)", accent: "#D97757", fill: "#A94626", onFill: "#FFFFFF", link: "#9C4A2C",
    success: "#2F7A46", warning: "#855800", danger: "#B3362B", info: "#2F66A8", editor: "#FEFDF8", chrome: "#F1EFE7", selection: "rgb(198 97 63 / 0.16)",
  },
  dark: {
    bg: "#1D1D1B", surface: "#252523", raised: "#2A2A28", elevated: "#2F2F2C", text: "#ECEBE6", text2: "#BBB8AE", text3: "#99968C",
    line: "rgb(236 234 225 / 0.1)", lineStrong: "rgb(236 234 225 / 0.19)", accent: "#D97757", fill: "#E2997C", onFill: "#1C1C1C", link: "#E2997C",
    success: "#7BC08F", warning: "#E0B25A", danger: "#F08579", info: "#85B3E8", editor: "#1D1D1B", chrome: "#171715", selection: "rgb(217 119 87 / 0.22)",
  },
} as const;
export type ThemeName = keyof typeof themes;
export type Theme = { [K in keyof (typeof themes)["light"]]: string };

export const font = {
  title: "'Funnel Display Variable', sans-serif",
  ui: "'Instrument Sans Variable', sans-serif",
  mono: "'JetBrains Mono Variable', monospace",
} as const;

/** Arrives and settles. */
export const settle = Easing.bezier(0.16, 1, 0.3, 1);
/** Starts and stops by itself: camera, window and cursor moves. */
export const travel = Easing.bezier(0.6, 0, 0.2, 1);

/** Usual lengths in film frames: feedback 7, dialog 15, pointer 34, camera 44. */
export const PACE = { feedback: 7, dialog: 15, pointer: 34, camera: 44 } as const;

/** Clamped interpolation between two film frames. */
export const ramp = (t: number, from: number, to: number, a = 0, b = 1, easing: (x: number) => number = settle): number =>
  interpolate(t, [from, to], [a, b], { easing, extrapolateLeft: "clamp", extrapolateRight: "clamp" });

/** 0 to 1 at `from`, back to 0 at `to`. Without `to` it stays. */
export const span = (t: number, from: number, to = 1e9, fade = 12): number => Math.min(ramp(t, from, from + fade), 1 - ramp(t, to - fade, to));
