/** The demo project's files (marketing/revision-01/demo/checkout), laid out for the screen. */
import { BUGGY } from "../../story.ts";
import type { CodeLine } from "../../ui/kit.tsx";

export const CODE_SIZE = 19;
export const ROW = Math.round(CODE_SIZE * 1.75);
/** JetBrains Mono advance width. */
export const CHAR = CODE_SIZE * 0.6;
/** Gutter and mark column of `Code`. */
export const GUTTER = CODE_SIZE * 4.1;

/** charge.ts with line 8 soft-wrapped, as VS Code word wrap shows it. */
export const CHARGE: readonly CodeLine[] = BUGGY.flatMap((text, i): CodeLine[] => {
  if (i !== 7) return [{ text, n: i + 1 }];
  const at = text.indexOf("currency:");
  return [{ text: text.slice(0, at).trimEnd(), n: 8 }, { text: `        ${text.slice(at)}` }];
});

export const GATEWAY: readonly CodeLine[] = [
  { n: 7, text: "export interface ChargeRequest {" },
  { n: 8, text: "  amount: number;" },
  { n: 9, text: '  currency: Order["currency"];' },
  { n: 10, text: "  idempotencyKey: string;" },
  { n: 11, text: "}" },
  { n: 12, text: "" },
  { n: 13, text: "/** It charges once per idempotency key. */" },
  { n: 14, text: "export interface Gateway {" },
  { n: 15, text: "  charge(request: ChargeRequest): Promise<{ id: string }>;" },
  { n: 16, text: "}" },
];

export const TEST_SOURCE: readonly CodeLine[] = [
  { n: 11, text: "    async charge({ amount, idempotencyKey }) {" },
  { n: 12, text: "      charges.set(idempotencyKey, amount);" },
  { n: 13, text: '      if (++calls === 1) throw Object.assign(new Error("gateway timeout"), { name: "TimeoutError" });' },
  { n: 14, text: "      return { id: idempotencyKey };" },
  { n: 15, text: "    }," },
];
