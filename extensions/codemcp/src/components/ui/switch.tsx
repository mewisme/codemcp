import * as React from "react"
import { cn } from "cn"
import { Switch as SwitchPrimitive } from "radix-ui"

/** Radix switch with fixed track/thumb geometry. The thumb travels the track
 * width minus its own width. Pixels, not rem: the Webview root font size is not 16px, and a rem thumb
 * would stop short of the track end while the track itself is fixed in px. */
function Switch({
  className,
  size = "default",
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root> & {
  size?: "sm" | "default"
}) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-size={size}
      className={cn(
        "peer group/switch relative inline-flex shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent shadow-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 aria-invalid:ring-2 aria-invalid:ring-destructive/30 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-primary data-[state=unchecked]:bg-input dark:data-[state=unchecked]:bg-input/80 ",
        size === "sm" ? "h-[18px] w-[30px]" : "h-[20px] w-[36px]",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn("pointer-events-none block shrink-0 rounded-full bg-background shadow-sm transition-transform duration-150 data-[state=unchecked]:translate-x-0 dark:data-[state=checked]:bg-primary-foreground", size === "sm" ? "size-[14px] data-[state=checked]:translate-x-[12px]" : "size-[16px] data-[state=checked]:translate-x-[16px]")}
      />
    </SwitchPrimitive.Root>
  )
}

export { Switch }