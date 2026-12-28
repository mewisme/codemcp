/**
 * Whether a switch is on. Only the boolean `true` counts: a settings file edited by hand may hold `"false"` or `1`, and such
 * a value must never turn something on. While nothing is set, VS Code gives the default of `package.json`.
 */
export function switchOn(config: { get(key: string): unknown }, key: string): boolean {
  return config.get(key) === true;
}
