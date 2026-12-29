import type { Charge, Gateway } from "../../src/payments/gateway.ts";

/**
 * A provider that charges once per idempotency key. The first `timeouts` calls time out after the money has moved, as a slow
 * network does.
 */
export function fakeGateway({ timeouts = 0 } = {}) {
  const charges: Charge[] = [];
  let calls = 0;
  const gateway: Gateway = {
    async charge({ amount, idempotencyKey }) {
      let charge = charges.find((c) => c.idempotencyKey === idempotencyKey);
      if (charge === undefined) {
        charge = { id: `ch_${charges.length + 1}`, amount, idempotencyKey };
        charges.push(charge);
      }
      calls += 1;
      if (calls <= timeouts) throw new DOMException("gateway timeout", "TimeoutError");
      return charge;
    },
    async refund() {},
  };
  return { gateway, charges };
}
