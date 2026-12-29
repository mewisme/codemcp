/** Colours of the desk surfaces: paper-white, warm greys, one clay accent, printed-ink syntax colours. */
import { color } from "../../lib/tokens.ts";

export const ui = {
  paper: "#FFFFFF",
  chrome: "#F9F7F3",
  field: "#FFFFFF",
  line: "#E6E0D6",
  lineStrong: "#D3CABD",
  ink: color.ink,
  text: "#4A433C",
  soft: "#746A60",
  faint: "#A1978B",
  clay: color.clay,
  claySoft: "rgb(198 97 63 / 0.16)",
  select: "#EFE9DF",
  green: color.green,
  greenTint: "rgb(46 125 79 / 0.13)",
  red: color.red,
  redTint: "rgb(179 55 43 / 0.11)",
  amber: "#8A5800",
} as const;

export const syntax = {
  keyword: "#A9411C",
  string: "#4C6B2A",
  number: "#8A5800",
  call: "#7A5210",
  type: "#2B6B5E",
  plain: color.ink,
  punctuation: "#6F655B",
} as const;
