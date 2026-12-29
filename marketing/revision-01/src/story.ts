/**
 * The demo story shared by every scene. The code, the failing and passing test output and the line numbers
 * are those of marketing/revision-01/demo/checkout (`pnpm demo:test` reproduces the failure).
 */
export const PROJECT = "checkout";
export const PROMPT = "Customers are being charged twice. Find out why.";
export const FILE = "src/payments/charge.ts";
export const TEST_FILE = "test/charge.test.ts";
export const TEST_NAME = "charges once when the gateway times out";
export const FAILURE = "expected 1 charge, got 2";
export const COMMIT_MESSAGE = "fix(payments): reuse one idempotency key per order";

/** charge.ts as it is, numbered from 1. Line 6 is the bug. */
export const BUGGY: readonly string[] = [
  'import { randomUUID } from "node:crypto";',
  'import { isTimeout, type Gateway, type Order } from "./gateway.ts";',
  "",
  "export async function chargeOrder(gateway: Gateway, order: Order, attempts = 3) {",
  "  for (let attempt = 1; ; attempt++) {",
  "    const idempotencyKey = randomUUID();",
  "    try {",
  "      return await gateway.charge({ amount: order.total, currency: order.currency, idempotencyKey });",
  "    } catch (error) {",
  "      if (attempt >= attempts || !isTimeout(error)) throw error;",
  "    }",
  "  }",
  "}",
];

/** The proposed change: one line leaves the retry loop and names the order. */
export const DIFF: readonly { text: string; mark?: "add" | "del"; n?: number }[] = [
  { n: 4, text: "export async function chargeOrder(gateway: Gateway, order: Order, attempts = 3) {" },
  { n: 5, text: "  const idempotencyKey = `order-${order.id}`;", mark: "add" },
  { n: 6, text: "  for (let attempt = 1; ; attempt++) {" },
  { text: "    const idempotencyKey = randomUUID();", mark: "del" },
  { n: 7, text: "    try {" },
];
