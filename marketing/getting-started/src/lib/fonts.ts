import "@vscode/codicons/dist/codicon.css";
import funnel from "@fontsource-variable/funnel-display/files/funnel-display-latin-wght-normal.woff2";
import instrument from "@fontsource-variable/instrument-sans/files/instrument-sans-latin-wght-normal.woff2";
import mono from "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2";
import codicon from "@vscode/codicons/dist/codicon.ttf";
import { loadFont } from "@remotion/fonts";

/** Interfaces are measured only after this. */
export const fontsReady: Promise<unknown> = Promise.all([
  loadFont({ family: "Funnel Display Variable", url: funnel, weight: "300 800" }),
  loadFont({ family: "Instrument Sans Variable", url: instrument, weight: "400 700" }),
  loadFont({ family: "JetBrains Mono Variable", url: mono, weight: "100 800" }),
  loadFont({ family: "codicon", url: codicon }),
]);
