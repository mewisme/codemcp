import { chargeOrder } from "../payments/charge.ts";
import type { Gateway } from "../payments/gateway.ts";
import type { Order } from "./order.ts";

/** The nightly job: charges every order that was shipped on account. */
export async function collectUnpaid(gateway: Gateway, orders: Order[]) {
  for (const order of orders) {
    await chargeOrder(gateway, order);
  }
}
