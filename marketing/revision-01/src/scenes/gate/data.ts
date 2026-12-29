/**
 * The approval the film shows, with the product's own wording (l10n/en.json, gateway locales/en.toml). The JSON is what
 * `approval_preview` sends for `edit_file` (serde's key order, two-space indent).
 */
import { FILE } from "../../story.ts";

const OLD_TEXT = "  for (let attempt = 1; ; attempt++) {\n    const idempotencyKey = randomUUID();\n";
const NEW_TEXT = "  const idempotencyKey = `order-${order.id}`;\n  for (let attempt = 1; ; attempt++) {\n";

export const EDIT_JSON = JSON.stringify({ edits: [{ newText: NEW_TEXT, oldText: OLD_TEXT }], path: FILE }, null, 2);
/** Byte length and sha256 prefix of EDIT_JSON, as the Telegram decision message prints them. */
export const EDIT_DIGEST = "278 B · sha256 342e07ed1ad0b9cd";

export const PRINCIPAL = "ChatGPT";
export const TRANSPORT = "openai-tunnel";
export const SESSION_SCOPE = "Allow changes to this path for the session";
export const MODES = ["Read Only", "Ask for Approval", "Auto Execute", "Trusted Workspace", "Full Control"] as const;
