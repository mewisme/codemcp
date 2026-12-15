import type * as React from "react";

import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import { Slot as SlotPrimitive } from "radix-ui";

const statusVariants = cva("inline-flex w-fit shrink-0 items-center gap-1 overflow-hidden rounded-full border px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors", {
  variants: {
    variant: {
      default: "border-transparent bg-muted text-muted-foreground **:data-[slot=status-indicator]:bg-muted-foreground",
      success: "border-success/30 bg-success/10 text-success **:data-[slot=status-indicator]:bg-success",
      error: "border-destructive/20 bg-destructive/10 text-destructive **:data-[slot=status-indicator]:bg-destructive",
      warning: "border-warning/30 bg-warning/10 text-warning **:data-[slot=status-indicator]:bg-warning",
      info: "border-border bg-muted text-foreground **:data-[slot=status-indicator]:bg-foreground",
    },
  },
  defaultVariants: {
    variant: "default",
  },
});

interface StatusProps
  extends VariantProps<typeof statusVariants>, React.ComponentProps<"div"> {
  asChild?: boolean;
}

function Status({
  className,
  variant = "default",
  asChild,
  ...props
}: StatusProps) {
  const RootPrimitive = asChild ? SlotPrimitive.Slot : "div";

  return (
    <RootPrimitive
      data-slot="status"
      data-variant={variant}
      {...props}
      className={cn(statusVariants({ variant }), className)}
    />
  );
}

function StatusIndicator({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="status-indicator"
      {...props}
      className={cn("relative flex size-2 shrink-0 rounded-full before:absolute before:inset-0 before:animate-ping motion-reduce:before:hidden before:rounded-full before:bg-inherit after:absolute after:inset-0.5 after:rounded-full after:bg-inherit", className)}
    />
  );
}

function StatusLabel({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="status-label"
      {...props}
      className={cn("leading-none", className)}
    />
  );
}

export { Status, StatusIndicator, StatusLabel, statusVariants };