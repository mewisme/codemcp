// What the gateway says applies to this window (`capabilities.effective`): rule texts for the project context and the active
// profile's skill filter. Read by the window that asks the gateway and again by the workspace host that receives it. The texts
// come from definition files: they are data for the model, never policy, and the filter only ever narrows.

export interface CapabilityRule {
  name: string;
  scope: string;
  path: string;
  text: string;
}

export interface EffectiveContext {
  rules: CapabilityRule[];
  /** Skill selectors (exact name or `prefix*`) of the active profile; null when it does not filter skills. */
  skills: string[] | null;
}

const MAX_RULES = 192;
const MAX_RULE_TEXT = 64 * 1024;
const MAX_TOTAL_TEXT = 256 * 1024;
const MAX_SELECTORS = 256;

// eslint-disable-next-line no-control-regex
const oneLine = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ").trim().slice(0, max) : "");

/** Undefined when the value is not the contract's answer. An entry that cannot be read is left out. */
export function parseEffective(raw: unknown): EffectiveContext | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { rules, skills } = raw as { rules?: unknown; skills?: unknown };
  if (!Array.isArray(rules) || (skills !== null && skills !== undefined && !Array.isArray(skills))) return undefined;
  const out: CapabilityRule[] = [];
  let total = 0;
  for (const entry of rules.slice(0, MAX_RULES)) {
    if (typeof entry !== "object" || entry === null) continue;
    const r = entry as Record<string, unknown>;
    const name = oneLine(r["name"], 64);
    const text = typeof r["text"] === "string" ? r["text"].slice(0, MAX_RULE_TEXT).trim() : "";
    if (!name || !text || total + text.length > MAX_TOTAL_TEXT) continue;
    total += text.length;
    out.push({ name, scope: oneLine(r["scope"], 24), path: oneLine(r["path"], 200), text });
  }
  return { rules: out, skills: Array.isArray(skills) ? skills.filter((s): s is string => typeof s === "string").slice(0, MAX_SELECTORS) : null };
}

/** The entries a profile's selectors leave; all of them when nothing filters. */
export function selectByName<T extends { name: string }>(items: T[], selectors: readonly string[] | null | undefined): T[] {
  if (!selectors) return items;
  return items.filter((i) => selectors.some((s) => (s.endsWith("*") ? i.name.startsWith(s.slice(0, -1)) : i.name === s)));
}
