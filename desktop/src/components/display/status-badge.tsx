import type { ComponentProps } from "react"

import {
  type StatusBadgeTone,
  statusToneClasses,
} from "@/components/display/status-badge-tone"
import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"

export type { StatusBadgeTone } from "@/components/display/status-badge-tone"

export function StatusBadge({
  tone,
  className,
  ...props
}: Omit<ComponentProps<typeof Badge>, "variant"> & {
  tone: StatusBadgeTone
}) {
  return (
    <Badge
      variant="outline"
      data-status-tone={tone}
      className={cn(statusToneClasses[tone], className)}
      {...props}
    />
  )
}
