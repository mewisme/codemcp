import { semanticStatusTone } from "@/components/display/semantic-status"
import {
  StatusBadge,
  type StatusBadgeTone,
} from "@/components/display/status-badge"

export function SemanticStatusBadge({
  status,
  className,
}: {
  status: string
  className?: string
}) {
  const tone = semanticStatusTone(status)
  const badgeTone: StatusBadgeTone =
    tone === "danger" ? "error" : tone === "warning" ? "warn" : tone
  return (
    <StatusBadge tone={badgeTone} className={className}>
      {status}
    </StatusBadge>
  )
}
