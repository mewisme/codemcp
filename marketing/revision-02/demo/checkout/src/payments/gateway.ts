/** Amounts are in cents. */
export interface ChargeRequest {
  amount: number;
  idempotencyKey: string;
}

export interface RefundRequest {
  chargeId: string;
  idempotencyKey: string;
}

export interface Charge extends ChargeRequest {
  id: string;
}

/** The payment provider. It charges once per idempotency key. */
export interface Gateway {
  charge(request: ChargeRequest): Promise<Charge>;
  refund(request: RefundRequest): Promise<void>;
}

export function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}
