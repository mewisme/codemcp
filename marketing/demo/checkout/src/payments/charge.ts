import { randomUUID } from "node:crypto";
import { isTimeout, type Gateway, type Order } from "./gateway.ts";

export async function chargeOrder(gateway: Gateway, order: Order, attempts = 3) {
  for (let attempt = 1; ; attempt++) {
    const idempotencyKey = randomUUID();
    try {
      return await gateway.charge({ amount: order.total, currency: order.currency, idempotencyKey });
    } catch (error) {
      if (attempt >= attempts || !isTimeout(error)) throw error;
    }
  }
}
