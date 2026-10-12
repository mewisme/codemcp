import { Check, Wrench } from "lucide-react"

import { StatusBadge } from "@/components/display/status-badge"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"

import type { SetupComponent } from "../types"
import { Summary } from "./summary"

export function SystemStep({
  target,
  components,
}: {
  target?: {
    name: string
    platform: string
    arch: string
    distribution?: string
    state: string
  }
  components: SetupComponent[]
}) {
  const systemComponents = components.filter((component) =>
    ["system", "installation", "migration"].includes(component.id)
  )
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>System target</CardTitle>
          <CardDescription>
            Review the environment before provisioning the required runtime.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2">
          <Summary label="Target" value={target?.name ?? "-"} />
          <Summary label="Platform" value={target?.platform ?? "-"} />
          <Summary label="Architecture" value={target?.arch ?? "-"} />
          <Summary
            label="Distribution"
            value={target?.distribution || "Native"}
          />
        </CardContent>
      </Card>
      <ItemGroup className="gap-2">
        {systemComponents.map((component) => (
          <Item key={component.id} variant="outline">
            <ItemMedia variant="icon">
              {component.ready ? <Check /> : <Wrench />}
            </ItemMedia>
            <ItemContent>
              <ItemTitle>{component.id}</ItemTitle>
              <ItemDescription>
                {component.detail || component.state}
              </ItemDescription>
            </ItemContent>
            <StatusBadge
              tone={
                component.ready
                  ? "success"
                  : component.state === "failed" ||
                      component.state === "unavailable"
                    ? "error"
                    : "warn"
              }
            >
              {component.ready ? "Ready" : component.state}
            </StatusBadge>
          </Item>
        ))}
      </ItemGroup>
    </div>
  )
}
