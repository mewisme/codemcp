import type { ReactNode } from "react";
import type { Tone } from "@/ui/presentation/blocks";
import { Status, StatusIndicator, StatusLabel } from "@/components/registry/diceui/status";
import { toneOf } from "@/components/app/tone";
import { cn } from "cn";

const VARIANT = { ok: "success", warn: "warning", error: "error", neutral: "default" } as const;
export const statusVariantOf = (t: Tone | undefined) => VARIANT[toneOf(t)];


/** Colour, a single quiet status dot, and the host label; no decorative check icons. */
export function ToneStatus({ tone, children, className }: { tone: Tone | undefined; children: ReactNode; className?: string }) {
  return <Status variant={statusVariantOf(tone)} className={cn("min-w-0 max-w-full shrink rounded-2xl whitespace-normal", className)}><StatusIndicator className="size-1.5 before:hidden after:hidden" /><StatusLabel className="min-w-0 leading-tight [overflow-wrap:anywhere]">{children}</StatusLabel></Status>;
}
