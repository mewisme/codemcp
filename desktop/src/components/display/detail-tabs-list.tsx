import type { ComponentProps } from "react"

import { TabsList } from "@/components/ui/tabs"
import { cn } from "cn"

/** Shared inline, underline-style navigation for detail and inspect surfaces. */
export function DetailTabsList({
  className,
  ...props
}: Omit<ComponentProps<typeof TabsList>, "variant">) {
  return (
    <TabsList
      variant="line"
      className={cn(
        "h-auto max-w-full min-w-0 flex-wrap justify-start gap-x-2 gap-y-1 rounded-none border-b border-border/60 bg-transparent px-0 pb-1",
        "[&>[data-slot=tabs-trigger]]:min-w-0 [&>[data-slot=tabs-trigger]]:flex-none",
        className
      )}
      {...props}
    />
  )
}
