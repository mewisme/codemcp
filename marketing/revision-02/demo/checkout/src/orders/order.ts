export interface Order {
  id: number;
  email: string;
  /** In cents. */
  total: number;
}

export function formatMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
