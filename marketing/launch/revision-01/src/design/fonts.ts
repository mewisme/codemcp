import { loadFont } from "@remotion/fonts";
import manrope from "@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2";
import manropeExt from "@fontsource-variable/manrope/files/manrope-latin-ext-wght-normal.woff2";
import mono from "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2";
import codicon from "@vscode/codicons/dist/codicon.ttf";
import { font } from "./tokens.ts";

export const fontsReady = Promise.all([
  loadFont({ family: font.sans, url: manrope, weight: "200 800", unicodeRange: "U+0000-00FF,U+0131,U+0152-0153,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD" }),
  loadFont({ family: font.sans, url: manropeExt, weight: "200 800", unicodeRange: "U+0100-02BA,U+02BD-02C5,U+1E00-1EFF,U+2020,U+20A0-20AB,U+2113,U+2C60-2C7F,U+A720-A7FF" }),
  loadFont({ family: font.mono, url: mono, weight: "100 800" }),
  loadFont({ family: font.icons, url: codicon }),
]);
