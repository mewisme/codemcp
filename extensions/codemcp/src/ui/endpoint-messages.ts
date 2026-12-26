// What the Model endpoints forms of the Control Center page send to the host. Types and the strict decoder; free of `vscode`.
// The API key of a create form travels once, page to host, and is never echoed back.
import { ENDPOINT_ID, FAMILIES, type Family } from "./backends.js";

/** The draft of a new profile: a saved or built-in provider with the protocol and address the page showed for it, the name the owner
 * gave it, and the key (empty only for a custom provider). */
export interface EndpointCreateMessage { type: "endpoint.create"; templateId: string; name: string; key: string; family: Family; baseUrl: string }
/** A custom provider to save; `id` is empty for a new one. It holds no key. */
export interface EndpointTemplateMessage { type: "endpoint.template"; id: string; label: string; family: Family; baseUrl: string }
export type EndpointMessage = EndpointCreateMessage | EndpointTemplateMessage;

const only = (o: object, keys: readonly string[]): boolean => Object.keys(o).every((k) => keys.includes(k));
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const isFamily = (v: unknown): v is Family => (FAMILIES as readonly unknown[]).includes(v);

export function decodeEndpointMessage(raw: object): EndpointMessage | undefined {
  const type: unknown = Reflect.get(raw, "type");
  if (type === "endpoint.create") {
    const templateId: unknown = Reflect.get(raw, "templateId"), name: unknown = Reflect.get(raw, "name"), key: unknown = Reflect.get(raw, "key"), family: unknown = Reflect.get(raw, "family"), baseUrl: unknown = Reflect.get(raw, "baseUrl");
    return only(raw, ["type", "templateId", "name", "key", "family", "baseUrl"]) && typeof templateId === "string" && ENDPOINT_ID.test(templateId) && text(name, 120) && text(key, 4096) && isFamily(family) && text(baseUrl, 2048)
      ? { type, templateId, name, key, family, baseUrl } : undefined;
  }
  if (type === "endpoint.template") {
    const id: unknown = Reflect.get(raw, "id"), label: unknown = Reflect.get(raw, "label"), family: unknown = Reflect.get(raw, "family"), baseUrl: unknown = Reflect.get(raw, "baseUrl");
    return only(raw, ["type", "id", "label", "family", "baseUrl"]) && typeof id === "string" && (id === "" || ENDPOINT_ID.test(id)) && text(label, 120) && isFamily(family) && text(baseUrl, 2048)
      ? { type, id, label, family, baseUrl } : undefined;
  }
  return undefined;
}
