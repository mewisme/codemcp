/** Film tokens, derived from extensions/codemcp/src/theme/tokens.css and assets/branding. */
export const WIDTH = 1920;
export const HEIGHT = 1080;
export const FPS = 60;

export const color = {
  /* Dark world (the editor's warm neutral palette, deepened for film contrast) */
  ink: "#121110",
  bg: "#1d1d1b",
  surface1: "#252523",
  surface2: "#2a2a28",
  elevated: "#2f2f2c",
  line: "rgba(236,234,225,0.10)",
  lineStrong: "rgba(236,234,225,0.19)",
  text: "#ecebe6",
  text2: "#bbb8ae",
  text3: "#99968c",
  textDim: "#6e6c65",

  /* Light world (the gate) */
  cream: "#fefdf8",
  cream1: "#f7f6f0",
  cream2: "#eae8e2",
  creamLine: "rgba(61,57,41,0.13)",
  creamText: "#1f1e1b",
  creamText2: "#57554e",
  creamText3: "#6b685f",

  /* Brand */
  accent: "#d97757",
  clay: "#c6613f",
  accentFill: "#a94626",
  accentText: "#e2997c",
  accentSoft: "rgba(217,119,87,0.17)",

  success: "#7bc08f",
  successInk: "#2f7a46",
  danger: "#f08579",
  dangerInk: "#b3362b",
  warning: "#e0b25a",
  info: "#85b3e8",
} as const;

export const font = {
  sans: "Manrope Variable",
  mono: "JetBrains Mono Variable",
  icons: "codicon",
} as const;

export const shadow = {
  window: "0 40px 120px rgba(0,0,0,0.55), 0 8px 30px rgba(0,0,0,0.35), 0 0 0 1px rgba(236,234,225,0.09)",
  float: "0 20px 60px rgba(0,0,0,0.45), 0 0 0 1px rgba(236,234,225,0.10)",
  lift: "0 30px 80px rgba(61,57,41,0.18), 0 4px 14px rgba(61,57,41,0.10), 0 0 0 1px rgba(61,57,41,0.10)",
} as const;
