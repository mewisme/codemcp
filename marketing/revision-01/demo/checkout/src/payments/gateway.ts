export interface Order {
  id: string;
  total: number;
  currency: "USD" | "EUR";
}

export interface ChargeRequest {
  amount: number;
  currency: Order["currency"];
  idempotencyKey: string;
}

/** The payment provider. It charges once per idempotency key. */
export interface Gateway {
  charge(request: ChargeRequest): Promise<{ id: string }>;
}

export const isTimeout = (error: unknown): boolean =>
  error instanceof Error && error.name === "TimeoutError";
