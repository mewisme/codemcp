import { chargeOrder } from "../payments/charge.ts";
import type { Gateway } from "../payments/gateway.ts";
import type { Order } from "./order.ts";
import { receiptFor } from "./receipt.ts";

export async function placeOrder(gateway: Gateway, order: Order) {
  const charge = await chargeOrder(gateway, order);
  return receiptFor(order, charge);
}
