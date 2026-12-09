// The manifest's titles and descriptions are `%key%` references into package.nls.json; tests speak English, so resolve them.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The text of an extension `package.json` with every `"%key%"` replaced by its English string from the neighbouring package.nls.json. */
export function manifestText(packageJson: string): string {
  const nls = JSON.parse(readFileSync(join(dirname(packageJson), "package.nls.json"), "utf8")) as Record<string, string>;
  return readFileSync(packageJson, "utf8").replace(/"%([^%"]+)%"/g, (_m, k: string) => JSON.stringify(nls[k] ?? k));
}
