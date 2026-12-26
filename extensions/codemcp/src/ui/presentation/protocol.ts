// The messages between the extension host and the Control Center page. The page is a renderer: the host sends it ready-made
// blocks of already sanitized text, and it can answer with a few kinds of message only (the last two carry form values, decoded in forms/decode.ts). Everything the page sends is decoded
// here, field by field; anything else is dropped. It cannot name a command, a gateway method, a path or a URL.
import { ACTIONS, isActionId, isRoute } from "./actions.js";
import { ACTION_WIRE } from "../whats-new.js";
import { decodeFormCancel, decodeFormPick, decodeFormSubmit } from "../forms/decode.js";
import { decodeDialogAnswer } from "../dialog-types.js";
import { decodeTokenSave } from "../tokens-messages.js";
import { decodeAuthSave } from "../auth-policy-messages.js";
import { decodeRoutingMessage } from "../routing/message.js";
import { decodeEndpointMessage } from "../endpoint-messages.js";
import type { WebviewMessage } from "./blocks.js";

const TARGET = /^[A-Za-z0-9._:-]{1,80}$/;
const only = (o: object, keys: string[]): boolean => Object.keys(o).every((k) => keys.includes(k));

/** Strict decoder: the exact shape or nothing. Unknown types, extra fields, wrong types and oversize strings are all rejected. */
export function decodeWebviewMessage(raw: unknown): WebviewMessage | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const type: unknown = Reflect.get(raw, "type");
  switch (type) {
    case "ready":
      return only(raw, ["type"]) ? { type } : undefined;
    case "navigate": {
      const route: unknown = Reflect.get(raw, "route");
      return only(raw, ["type", "route"]) && isRoute(route) ? { type, route } : undefined;
    }
    case "action": {
      const action: unknown = Reflect.get(raw, "action");
      const target: unknown = Reflect.get(raw, "target");
      if (!only(raw, ["type", "action", "target"]) || !isActionId(action)) return undefined;
      if (target === undefined) return ACTIONS[action].kind === "command" && "target" in ACTIONS[action] ? undefined : { type, action };
      if (typeof target !== "string" || !TARGET.test(target)) return undefined;
      if (action.startsWith("release.") && !ACTION_WIRE.test(target)) return undefined;
      return { type, action, target };
    }
    case "filter": {
      const value: unknown = Reflect.get(raw, "value");
      return only(raw, ["type", "value"]) && typeof value === "string" && value.length <= 64 ? { type, value } : undefined;
    }
    case "token.save": return decodeTokenSave(raw);
    case "auth.save": return decodeAuthSave(raw);
    case "form.submit": return decodeFormSubmit(raw);
    case "form.cancel": return decodeFormCancel(raw);
    case "form.pick": return decodeFormPick(raw);
    case "routing.save":
    case "routing.sync": return decodeRoutingMessage(raw);
    case "endpoint.create":
    case "endpoint.template": return decodeEndpointMessage(raw);
    case "dialog.confirm":
    case "dialog.input":
    case "dialog.pick":
    case "dialog.copy": return decodeDialogAnswer(raw);
    default:
      return undefined;
  }
}
