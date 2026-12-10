// What a kernel may register as a tool of its own: the name and the bounded JSON Schema dialect its arguments are checked against.
//
// The kernel (Python or Bun) validates the arguments of every call itself, with a small validator of exactly this dialect; the
// host only decides here whether a registration is acceptable, so a cell cannot make the registry hold an unbounded schema, a
// name that shadows something else, or a keyword the kernel's validator would silently ignore. Both kernel validators and this
// check are tested against one shared fixture (test/fixtures/eval-schema-cases.json).

/** Keywords the dialect understands. Anything else is refused at registration (never silently ignored). */
export const SCHEMA_KEYWORDS: ReadonlySet<string> = new Set(["type", "enum", "const", "properties", "required", "additionalProperties", "items", "minItems", "maxItems", "minLength", "maxLength", "minimum", "maximum", "description", "title", "default"]);

const TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);

export const SCHEMA_LIMITS = { maxBytes: 16 * 1024, maxDepth: 8, maxNodes: 200, maxProperties: 64, maxEnum: 64 } as const;

/** Lower-case words and digits: no leading underscore, no dot, nothing that names a built-in of either language's objects. */
export const KERNEL_TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;

/** Names of the `tool` namespace itself and of properties every JavaScript object (or thenable) has. */
export const RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set(["list", "help", "call", "remove", "defined", "constructor", "prototype", "then", "catch", "finally", "tool", "runtime"]);

/** The reason a kernel may not define a tool with this name, or undefined when it may. */
export function kernelToolNameProblem(name: unknown): string | undefined {
  if (typeof name !== "string" || !KERNEL_TOOL_NAME.test(name)) return "a tool name is 1-48 lower-case letters, digits or underscores and starts with a letter";
  if (RESERVED_TOOL_NAMES.has(name)) return `\`${name}\` is a reserved name`;
  return undefined;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The first problem of a schema in the dialect, or undefined when the schema is acceptable. The root must describe an object. */
export function checkSchema(schema: unknown): string | undefined {
  if (!isObject(schema)) return "the parameters schema must be an object";
  let text: string;
  try {
    text = JSON.stringify(schema);
  } catch {
    return "the parameters schema must be plain JSON";
  }
  if (Buffer.byteLength(text, "utf8") > SCHEMA_LIMITS.maxBytes) return `the parameters schema is larger than ${SCHEMA_LIMITS.maxBytes} bytes`;
  if (schema["type"] !== "object") return "the parameters schema must have type \"object\"";
  const budget = { nodes: 0 };
  return node(schema, 1, budget);
}

function node(s: unknown, depth: number, budget: { nodes: number }): string | undefined {
  if (!isObject(s)) return "a schema must be an object";
  if (depth > SCHEMA_LIMITS.maxDepth) return `the schema nests deeper than ${SCHEMA_LIMITS.maxDepth} levels`;
  if (++budget.nodes > SCHEMA_LIMITS.maxNodes) return `the schema has more than ${SCHEMA_LIMITS.maxNodes} parts`;
  for (const k of Object.keys(s)) if (!SCHEMA_KEYWORDS.has(k)) return `the schema keyword \`${k}\` is not supported`;
  const t = s["type"];
  if (t !== undefined && !(typeof t === "string" ? TYPES.has(t) : Array.isArray(t) && t.length > 0 && t.length <= 7 && t.every((x) => typeof x === "string" && TYPES.has(x)))) return "type must name JSON types";
  const e = s["enum"];
  if (e !== undefined && (!Array.isArray(e) || e.length === 0 || e.length > SCHEMA_LIMITS.maxEnum)) return `enum must list 1-${SCHEMA_LIMITS.maxEnum} values`;
  for (const k of ["minItems", "maxItems", "minLength", "maxLength"] as const) {
    const v = s[k];
    if (v !== undefined && !(typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1_000_000)) return `${k} must be a non-negative integer`;
  }
  for (const k of ["minimum", "maximum"] as const) {
    const v = s[k];
    if (v !== undefined && !(typeof v === "number" && Number.isFinite(v))) return `${k} must be a number`;
  }
  const req = s["required"];
  if (req !== undefined && !(Array.isArray(req) && req.length <= SCHEMA_LIMITS.maxProperties && req.every((x) => typeof x === "string"))) return "required must list property names";
  for (const k of ["description", "title"] as const) {
    const v = s[k];
    if (v !== undefined && !(typeof v === "string" && v.length <= 2000)) return `${k} must be a short string`;
  }
  const props = s["properties"];
  if (props !== undefined) {
    if (!isObject(props)) return "properties must be an object";
    const names = Object.keys(props);
    if (names.length > SCHEMA_LIMITS.maxProperties) return `a schema may have at most ${SCHEMA_LIMITS.maxProperties} properties`;
    for (const n of names) {
      const r = node(props[n], depth + 1, budget);
      if (r !== undefined) return r;
    }
  }
  const ap = s["additionalProperties"];
  if (ap !== undefined && typeof ap !== "boolean") {
    const r = node(ap, depth + 1, budget);
    if (r !== undefined) return r;
  }
  if (s["items"] !== undefined) {
    const r = node(s["items"], depth + 1, budget);
    if (r !== undefined) return r;
  }
  return undefined;
}
