// A gateway double that keeps endpoint definitions the way the real one does: a whole definition replaces the stored one, a
// change names the revision it was made from, and what was removed is not made again by a change.
import { createHash, randomUUID } from "node:crypto";
import { ProtocolError } from "@codemcp/protocol";

export type Json = Record<string, unknown>;

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

const definition = (e: Json): unknown => [
  e["creationId"] ?? "", e["id"], e["label"], e["family"], e["baseUrl"], e["timeoutMs"],
  (e["headers"] as Json[]).map((h) => h["name"]),
  (e["accounts"] as Json[]).map((a) => [a["label"], a["maxConcurrent"]]),
  (e["models"] as Json[]).filter((m) => m["source"] !== "discovered").map((m) => [m["id"], m["contextWindow"] ?? null, m["maxOutput"] ?? null, m["capabilities"]]),
];

export function endpointGateway(seed: { endpoints: Json[]; templates?: Json[] }, base: Json) {
  const endpoints = new Map(structuredClone(seed.endpoints).map((e) => [e["id"] as string, e]));
  const templates = new Map(structuredClone(seed.templates ?? []).map((t) => [t["id"] as string, t]));
  const calls: [string, Json][] = [];
  /** Runs once, just before the next write is applied: what another window does in between. */
  const hooks: (() => void)[] = [];
  const missing = (what: string): never => { throw new ProtocolError("InvalidRequest", `no such ${what}`); };
  const check = (stored: Json | undefined, revision: unknown, of: (s: Json) => unknown, what: string): Json => {
    if (!stored) return missing(what);
    if (digest(of(stored)) !== revision) throw new ProtocolError("Conflict", "the definition changed since it was loaded");
    return stored;
  };
  const templateDefinition = (t: Json): unknown => [t["creationId"] ?? "", t["id"], t["label"], t["family"], t["baseUrl"]];
  const list = (): Json => structuredClone({
    ...base,
    endpoints: [...endpoints.values()].map((e) => ({ ...e, revision: digest(definition(e)) })),
    templates: [...templates.values()].map((t) => ({ ...t, revision: digest(templateDefinition(t)) })),
  });

  async function gateway(method: string, payload: Json): Promise<Json> {
    await Promise.resolve();
    if (method === "managed.endpoint.list") return list();
    calls.push([method, structuredClone(payload)]);
    hooks.shift()?.();
    if (method === "managed.endpoint.upsert") {
      const next = structuredClone(payload["endpoint"] as Json);
      const id = next["id"] as string;
      const create = payload["create"] === true;
      if (create && endpoints.has(id)) throw new ProtocolError("InvalidRequest", "an endpoint with this id exists");
      const old = create ? undefined : check(endpoints.get(id), payload["expectedRevision"], definition, "endpoint");
      const kept = (field: string, key: string, value: unknown) => (old?.[field] as Json[] | undefined)?.find((x) => x[key] === value);
      endpoints.set(id, {
        ...old, ...next,
        creationId: old ? old["creationId"] : randomUUID(),
        accounts: (next["accounts"] as Json[]).map((a) => ({ hasKey: false, health: { state: "nokey", inFlight: 0 }, ...kept("accounts", "label", a["label"]), ...a })),
        headers: (next["headers"] as Json[]).map((h) => ({ hasSecret: false, ...kept("headers", "name", h["name"]), ...h })),
        models: [
          ...((old?.["models"] as Json[] | undefined) ?? []).filter((m) => m["source"] === "discovered" && !(next["models"] as Json[]).some((n) => n["id"] === m["id"])),
          ...(next["models"] as Json[]).map((m) => ({ source: "manual", accounts: [], effort: { support: "unknown", levels: [], from: null }, ...m })),
        ],
      });
    } else if (method === "managed.endpoint.remove") {
      const id = payload["id"] as string;
      if (payload["expectedRevision"] !== undefined) check(endpoints.get(id), payload["expectedRevision"], definition, "endpoint");
      endpoints.delete(id);
    } else if (method === "managed.template.upsert") {
      const next = structuredClone(payload["template"] as Json);
      const id = next["id"] as string;
      const create = payload["create"] === true;
      if (!create) check(templates.get(id), payload["expectedRevision"], templateDefinition, "gateway template");
      templates.set(id, { profiles: [], builtIn: false, ...templates.get(id), ...next, creationId: create ? randomUUID() : templates.get(id)?.["creationId"] });
    } else if (method === "managed.endpoint.setCredential") {
      const account = (endpoints.get(payload["endpoint"] as string)?.["accounts"] as Json[] | undefined)?.find((a) => a["label"] === payload["account"]);
      if (!account) missing("account");
      account!["hasKey"] = true;
    }
    return list();
  }

  return { gateway, calls, endpoints, templates, hooks, list };
}
