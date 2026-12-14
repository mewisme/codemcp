import * as React from "react";
import type { Button as HostButton } from "@/ui/presentation/actions";
import { Button } from "@/components/ui/button";
import { Codicon } from "@/components/app/codicon";
import { keyOf, press } from "@/components/app/press";


/** One host-described button. A disabled button stays visible, does nothing, and says why in real text beside it. */
export function ActionButton({ b, className }: { b: HostButton; className?: string }) {
  const reasonId = React.useId();
  const reason = b.disabledReason;
  const variant = b.danger === true ? "destructive" : b.primary === true ? "default" : "secondary";
  const btn = (
    <Button
      type="button"
      size="sm"
      variant={variant}
      data-key={keyOf(b)}
      title={b.label}
      aria-disabled={reason !== undefined ? true : undefined}
      aria-describedby={reason !== undefined ? reasonId : undefined}
      className={`h-auto min-h-7 max-w-full py-1 text-center whitespace-normal ${reason !== undefined ? "opacity-50 cursor-not-allowed " : ""}${className ?? ""}`}
      onClick={() => press(b)}
    >
      {b.icon !== undefined ? <Codicon name={b.icon} /> : null}
      <span className="min-w-0 [overflow-wrap:anywhere]">{b.label}</span>
    </Button>
  );
  if (reason === undefined) return btn;
  return (
    <span className="inline-flex max-w-full flex-col items-start gap-0.5">
      {btn}
      <span id={reasonId} className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{reason}</span>
    </span>
  );
}

/** A wrapping group of buttons: one row while it fits, whole buttons wrap as the container narrows, and a label wraps only when its button alone is wider than the container. */
export function ActionGroup({ items, label, className }: { items: HostButton[]; label?: string; className?: string }) {
  if (items.length === 0) return null;
  return (
    <div role="group" aria-label={label} className={`flex flex-wrap items-start gap-2 ${className ?? ""}`}>
      {items.map((b) => <ActionButton key={keyOf(b)} b={b} />)}
    </div>
  );
}
