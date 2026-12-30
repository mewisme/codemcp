import assert from "node:assert/strict";
import { test } from "node:test";
import { placeOrder } from "../src/orders/place-order.ts";
import { fakeGateway } from "./support/fake-gateway.ts";

test("sends a receipt for the amount charged", async () => {
  const { gateway } = fakeGateway();
  const receipt = await placeOrder(gateway, { id: 1042, email: "sam@example.com", total: 4800 });
  assert.equal(receipt.subject, "Receipt for order 1042");
  assert.equal(receipt.text, "You paid $48.00. Charge ch_1.");
});
