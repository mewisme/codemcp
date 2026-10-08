import * as React from "react"
import { ScrollArea as ScrollAreaPrimitive } from "radix-ui"

import { cn } from "cn"
import {
  ScrollArea as ShadcnScrollArea,
  ScrollBar,
} from "@/components/ui/scroll-area"

type ScrollDirection = "vertical" | "horizontal" | "both"
type Props = React.ComponentProps<typeof ScrollAreaPrimitive.Root> & {
  scrollbars?: ScrollDirection
}

// Keep the shadcn component unmodified; only the extended modes use a
// separate Radix root to place both scrollbars beside the viewport.
function ScrollArea({
  className,
  children,
  scrollbars = "vertical",
  ...props
}: Props) {
  if (scrollbars === "vertical") {
    return (
      <ShadcnScrollArea
        data-scrollbars="vertical"
        className={className}
        {...props}
      >
        {children}
      </ShadcnScrollArea>
    )
  }

  return (
    <ScrollAreaPrimitive.Root
      data-slot="scroll-area"
      data-scrollbars={scrollbars}
      className={cn("relative", className)}
      {...props}
    >
      <ScrollAreaPrimitive.Viewport
        data-slot="scroll-area-viewport"
        className="size-full rounded-[inherit] transition-[color,box-shadow] outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-1"
      >
        {children}
      </ScrollAreaPrimitive.Viewport>
      {scrollbars === "both" ? <ScrollBar /> : null}
      <ScrollBar orientation="horizontal" />
      <ScrollAreaPrimitive.Corner />
    </ScrollAreaPrimitive.Root>
  )
}

export { ScrollArea }
