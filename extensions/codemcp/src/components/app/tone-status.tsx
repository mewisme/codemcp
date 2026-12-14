import type { ReactNode } from "react";
import type { Tone } from "@/ui/presentation/blocks";
import { Status, StatusIndicator, StatusLabel } from "@/components/registry/diceui/status";
import { toneOf } from "@/components/app/tone";
import { cn } from "cn";

const VARIANT = { ok: "success", warn: "warning", error: "error", neutral: "default" } as const;
export const statusVariantOf = (t: Tone | undefined) => VARIANT[toneOf(t)];

/** A state dot for a host tone. Only states that need attention pulse (and not at all with prefers-reduced-motion). */
export function ToneDot({ tone }: { tone: Tone | undefined }) {
  const t = toneOf(tone);
  return <StatusIndicator className={cn(t !== "warn" && t !== "error" && "before:hidden")} />;
}

/** A compact state pill: dot, then the words the host chose. Long words wrap inside the pill; the pill never grows past its container. */
export function ToneStatus({ tone, children, className }: { tone: Tone | undefined; children: ReactNode; className?: string }) {
  return <Status variant={statusVariantOf(tone)} className={cn("min-w-0 max-w-full shrink rounded-2xl whitespace-normal", className)}><ToneDot tone={tone} /><StatusLabel className="min-w-0 leading-tight [overflow-wrap:anywhere]">{children}</StatusLabel></Status>;
}
