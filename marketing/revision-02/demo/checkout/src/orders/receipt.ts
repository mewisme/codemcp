import type { Charge } from "../payments/gateway.ts";
import { formatMoney, type Order } from "./order.ts";

export function receiptFor(order: Order, charge: Charge) {
  return {
    to: order.email,
    subject: `Receipt for order ${order.id}`,
    text: `You paid ${formatMoney(charge.amount)}. Charge ${charge.id}.`,
  };
}
