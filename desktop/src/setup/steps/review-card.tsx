import type { ComponentType } from "react"

import { Badge } from "@/components/ui/badge"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"

export function ReviewCard({
  icon: Icon,
  title,
  description,
  skipped,
}: {
  icon: ComponentType<{ className?: string }>
  title: string
  description: string
  skipped: boolean
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-start gap-3">
          <span className="flex size-10 items-center justify-center rounded-lg bg-muted">
            <Icon className="size-5" />
          </span>
          <div>
            <CardTitle>{title}</CardTitle>
            <CardDescription className="mt-1">{description}</CardDescription>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <Badge variant="outline">
          {skipped ? "Skipped for now" : "Does not affect required readiness"}
        </Badge>
      </CardContent>
    </Card>
  )
}
