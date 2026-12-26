import * as React from "react";
import type { Button as HostButton } from "@/ui/presentation/actions";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { Icon } from "@/components/app/icon";
import { keyOf, press } from "@/components/app/press";
import { actionClusters } from "@/lib/action-clusters";


/** One host-described button. A disabled button stays visible, does nothing, and says why in real text beside it. */
export function ActionButton({ b, className, quiet }: { b: HostButton; className?: string; quiet?: boolean }) {
  const reasonId = React.useId();
  const reason = b.disabledReason;
  const link = b.link === true;
  const variant = link ? "link" : b.danger === true ? "destructive" : b.primary === true ? "default" : "outline";
  const iconOnly = b.iconOnly === true && b.icon !== undefined;
  const btn = (
    <Button
      type="button"
      size={iconOnly ? "icon-sm" : "sm"}
      variant={variant}
      aria-label={iconOnly ? b.label : undefined}
      data-key={keyOf(b)}
      title={quiet === true && reason !== undefined ? `${b.label}: ${reason}` : b.label}
      aria-disabled={reason !== undefined ? true : undefined}
      aria-pressed={b.pressed}
      aria-describedby={reason !== undefined && quiet !== true ? reasonId : undefined}
      className={`min-w-0 max-w-full gap-1.5 whitespace-nowrap ${link ? `cc-link${b.danger === true ? " cc-link-danger" : ""} ` : ""}${reason !== undefined ? b.pressed === true ? "cursor-default " : "opacity-50 cursor-not-allowed " : ""}${className ?? ""}`}
      onClick={() => press(b)}
    >
      {b.icon !== undefined ? <Icon name={b.icon} /> : link && b.danger !== true ? <Icon name="arrow-right" /> : null}
      {iconOnly ? null : <span className="min-w-0">{b.label}</span>}
    </Button>
  );
  if (reason === undefined || quiet === true || iconOnly) return btn;
  return (
    <span className="inline-flex max-w-full flex-col items-start gap-0.5">
      {btn}
      <span id={reasonId} className="w-0 min-w-full text-xs text-muted-foreground [overflow-wrap:anywhere]">{reason}</span>
    </span>
  );
}

/** A row of actions, spaced apart; only the parts of one split button are joined (see actionClusters). */
export function ActionGroup({ items, label, className }: { items: HostButton[]; label?: string; className?: string }) {
  if (items.length === 0) return null;
  return (
    <div role="group" aria-label={label} className={`@container/actions cc-action-group ${className ?? ""}`}>
      {actionClusters(items).map((cluster, i) =>
        cluster.length > 1 ? (
          <ButtonGroup key={i}>
            {cluster.map((b) => <ActionButton key={keyOf(b)} b={b} quiet />)}
          </ButtonGroup>
        ) : <ActionButton key={keyOf(cluster[0]!)} b={cluster[0]!} quiet />,
      )}
    </div>
  );
}
