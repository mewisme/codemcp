// Strict decoder of the routing editor's messages: the exact shape or nothing, like the rest of the page protocol.
import { ENDPOINT_ID, MAX_WORKLOAD_MODELS, WORKLOADS } from "../backends.js";
import type { RouteRef } from "./draft.js";
import type { RoutingMessage, RoutingWorkload } from "./types.js";

const only = (o: object, keys: string[]): boolean => Object.keys(o).every((k) => keys.includes(k));
const text = (v: unknown, max: number): v is string => typeof v === "string" && v !== "" && v.length <= max && ![...v].some((c) => (c.codePointAt(0) ?? 0) < 32);

function ref(v: unknown): RouteRef | undefined {
  if (typeof v !== "object" || v === null || !only(v, ["endpoint", "model", "effort"])) return undefined;
  const endpoint: unknown = Reflect.get(v, "endpoint");
  const model: unknown = Reflect.get(v, "model");
  const effort: unknown = Reflect.get(v, "effort");
  if (typeof endpoint !== "string" || !ENDPOINT_ID.test(endpoint) || !text(model, 256)) return undefined;
  if (effort !== null && !text(effort, 32)) return undefined;
  return { endpoint, model, effort };
}

export function decodeRoutingMessage(raw: object): RoutingMessage | undefined {
  const type: unknown = Reflect.get(raw, "type");
  if (type === "routing.sync") return only(raw, ["type"]) ? { type } : undefined;
  if (type !== "routing.save" || !only(raw, ["type", "workload", "revision", "refs"])) return undefined;
  const workload: unknown = Reflect.get(raw, "workload");
  const revision: unknown = Reflect.get(raw, "revision");
  const list: unknown = Reflect.get(raw, "refs");
  if (!(WORKLOADS as readonly unknown[]).includes(workload) || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return undefined;
  if (!Array.isArray(list) || list.length > MAX_WORKLOAD_MODELS) return undefined;
  const refs = list.map(ref);
  if (refs.some((r) => r === undefined)) return undefined;
  return { type, workload: workload as RoutingWorkload, revision, refs: refs as RouteRef[] };
}
