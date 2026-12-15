// Adapted from LocalMode's SystemNoticeBanner (MIT, see ../PROVENANCE.md): an inline, non-modal notice for a state change.
// The upstream kind table (offline, model-switch, ...) is local-first specific, so the icon and tone come from the host here.
import * as React from "react";
import { cn } from "cn";

/** Visual tone of a notice. */
export type NoticeTone = "info" | "warning" | "success";

export interface SystemNoticeBannerProps extends React.ComponentProps<"div"> {
  tone?: NoticeTone;
  /** The icon the host chose (a Codicon element). Decorative: the words carry the meaning. */
  icon?: React.ReactNode;
  /** Trailing action. */
  action?: React.ReactNode;
}

export function SystemNoticeBanner({ tone = "info", icon, action, className, children, ...props }: SystemNoticeBannerProps) {
  return (
    <div
      role="status"
      data-slot="system-notice-banner"
      data-tone={tone}
      className={cn(
        "flex w-full min-w-0 items-start gap-2.5 rounded-md border px-3 py-2.5 text-sm leading-5",
        tone === "warning" && "border-warning/40 bg-warning/10 text-foreground",
        tone === "success" && "border-success/40 bg-success/10 text-foreground",
        tone === "info" && "border-border bg-muted/40 text-muted-foreground",
        className,
      )}
      {...props}
    >
      {icon ? <span aria-hidden="true" className={cn("inline-flex size-5 shrink-0 items-center justify-center leading-none", tone === "warning" && "text-warning", tone === "success" && "text-success")}>{icon}</span> : null}
      <span className="min-w-0 flex-1 leading-5 [overflow-wrap:anywhere]">{children}</span>
      {action ? <span className="shrink-0 self-center">{action}</span> : null}
    </div>
  );
}
