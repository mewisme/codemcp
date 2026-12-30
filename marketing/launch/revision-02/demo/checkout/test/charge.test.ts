import assert from "node:assert/strict";
import { test } from "node:test";
import { formatMoney, type Order } from "../src/orders/order.ts";
import { chargeOrder } from "../src/payments/charge.ts";
import { fakeGateway } from "./support/fake-gateway.ts";

const order: Order = { id: 1042, email: "sam@example.com", total: 4800 };

test("charges the order total", async () => {
  const { gateway, charges } = fakeGateway();
  await chargeOrder(gateway, order);
  assert.deepEqual(charges.map((c) => c.amount), [4800]);
});

test("charges once when the gateway times out", async () => {
  const { gateway, charges } = fakeGateway({ timeouts: 1 });
  await chargeOrder(gateway, order);
  const amounts = charges.map((c) => formatMoney(c.amount)).join(" + ");
  assert.equal(charges.length, 1, `expected 1 charge, got ${charges.length} (${amounts})`);
});
