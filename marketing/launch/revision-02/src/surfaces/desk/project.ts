/** The demo project as the film shows it: text of demo/checkout and results of demo/captured. */
import references from "../../../demo/captured/references.json" with { type: "json" };
import search from "../../../demo/captured/search.json" with { type: "json" };

export const TERM = "idempotencyKey";

/** src/payments/charge.ts before the edit. */
export const CHARGE: readonly string[] = [
  'import type { Order } from "../orders/order.ts";',
  'import { isTimeout, type Gateway } from "./gateway.ts";',
  "",
  "const MAX_ATTEMPTS = 3;",
  "",
  "export async function chargeOrder(",
  "  gateway: Gateway,",
  "  order: Order,",
  ") {",
  "  for (let attempt = 1; ; attempt++) {",
  "    const idempotencyKey = crypto.randomUUID();",
  "    try {",
  "      return await gateway.charge({",
  "        amount: order.total,",
  "        idempotencyKey,",
  "      });",
  "    } catch (error) {",
  "      if (!isTimeout(error)) throw error;",
  "      if (attempt === MAX_ATTEMPTS) throw error;",
  "    }",
  "  }",
  "}",
];

/** Zero-based places of the edit: the line arrives above the loop, the old one leaves its first line. */
export const LOOP_ROW = 9;
export const KEY_ROW = 10;
export const NEW_KEY = "  const idempotencyKey = `order-${order.id}`;";
export const OLD_CALL = "crypto.randomUUID()";

/** src/orders/place-order.ts, the file the developer has open. */
export const PLACE_ORDER: readonly string[] = [
  'import { chargeOrder } from "../payments/charge.ts";',
  'import type { Gateway } from "../payments/gateway.ts";',
  'import type { Order } from "./order.ts";',
  'import { receiptFor } from "./receipt.ts";',
  "",
  "export async function placeOrder(gateway: Gateway, order: Order) {",
  "  const charge = await chargeOrder(gateway, order);",
  "  return receiptFor(order, charge);",
  "}",
];

export const COMMAND = 'node --test "test/*.test.ts"';
export const TESTS = ["charges the order total", "charges once when the gateway times out", "sends a receipt for the amount charged"] as const;
export const FAILED_AT = "test at test/charge.test.ts:15:1";
export const FAILURE = "expected 1 charge, got 2 ($48.00 + $48.00)";
export const COMMIT = "fix(payments): reuse one idempotency key per order";
export const FIRST_COMMIT = "feat(checkout): charge orders and send receipts";
export const HASH = "1e0590f";

export interface Hit {
  path: string;
  lines: { line: number; text: string }[];
}

function byFile(places: readonly { path: string; line: number; text?: string }[]): Hit[] {
  const files: Hit[] = [];
  for (const p of places) {
    let hit = files.find((h) => h.path === p.path);
    if (!hit) files.push((hit = { path: p.path, lines: [] }));
    hit.lines.push({ line: p.line, text: (p.text ?? "").trim() });
  }
  return files;
}

export const MATCHES = byFile(search.matches);
/** The first match of each payment file: the three the film shows. */
export const SHOWN = MATCHES.slice(0, 3).map((h) => ({ path: h.path, ...(h.lines[0] as Hit["lines"][number]) }));
export const MATCH_COUNT = search.matches.length;
export const USES = byFile(references.locations);
export const USE_COUNT = references.count;
