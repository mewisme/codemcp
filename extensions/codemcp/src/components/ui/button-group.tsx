import * as React from "react";
import { cn } from "cn";

/** shadcn-style segmented control for related actions. Radix focus management
 * stays on each child Button; never use a group to change action semantics. */
export function ButtonGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="button-group"
      className={cn("cc-button-group inline-flex max-w-full min-w-0 flex-wrap items-stretch", className)}
      {...props}
    />
  );
}
