import type { Charge, Gateway } from "./gateway.ts";

export async function refundCharge(gateway: Gateway, charge: Charge) {
  const idempotencyKey = `refund-${charge.id}`;
  await gateway.refund({ chargeId: charge.id, idempotencyKey });
}
