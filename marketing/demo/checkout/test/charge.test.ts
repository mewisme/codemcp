import assert from "node:assert/strict";
import { test } from "node:test";
import { chargeOrder } from "../src/payments/charge.ts";
import type { Gateway } from "../src/payments/gateway.ts";

/** Charges, then loses the first reply, the way a slow provider does. */
function flakyGateway() {
  const charges = new Map<string, number>();
  let calls = 0;
  const gateway: Gateway = {
    async charge({ amount, idempotencyKey }) {
      charges.set(idempotencyKey, amount);
      if (++calls === 1) throw Object.assign(new Error("gateway timeout"), { name: "TimeoutError" });
      return { id: idempotencyKey };
    },
  };
  return { gateway, charges };
}

test("charges once when the gateway times out", async () => {
  const { gateway, charges } = flakyGateway();
  await chargeOrder(gateway, { id: "A1042", total: 4900, currency: "USD" });
  assert.equal(charges.size, 1, `expected 1 charge, got ${charges.size}`);
});
