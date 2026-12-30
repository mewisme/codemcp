import type { Order } from "../orders/order.ts";
import { isTimeout, type Gateway } from "./gateway.ts";

const MAX_ATTEMPTS = 3;

export async function chargeOrder(
  gateway: Gateway,
  order: Order,
) {
  for (let attempt = 1; ; attempt++) {
    const idempotencyKey = crypto.randomUUID();
    try {
      return await gateway.charge({
        amount: order.total,
        idempotencyKey,
      });
    } catch (error) {
      if (!isTimeout(error)) throw error;
      if (attempt === MAX_ATTEMPTS) throw error;
    }
  }
}
