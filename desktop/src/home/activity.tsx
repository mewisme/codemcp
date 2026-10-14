import { Activity } from "lucide-react"
import { useNavigate } from "react-router-dom"

import {
  Card,
  CardAction,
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
import { formatUserTime } from "@/lib/user-time"

import { CardLink } from "./components"
import type { HomeInsights } from "./insights"

export function ActivityCard({
  activity,
}: {
  activity: HomeInsights["activity"]
}) {
  const navigate = useNavigate()
  const insights = { activity }
  return (
    <>
      {insights.activity?.length ? (
        <Card size="sm" data-home-recent-activity className="min-w-0">
          <CardHeader>
            <div className="flex items-center gap-2">
              <Activity className="size-4 text-muted-foreground" />
              <CardTitle>Recent activity</CardTitle>
            </div>
            <CardDescription>Latest runtime stream events</CardDescription>
            <CardAction>
              <CardLink
                label="Open timeline"
                onClick={() => navigate("/activity?tab=activity")}
              />
            </CardAction>
          </CardHeader>
          <CardContent>
            <ItemGroup>
              {insights.activity.map((event, index) => {
                const kind =
                  typeof event.kind === "string" ? event.kind : "event"
                const phase = typeof event.phase === "string" ? event.phase : ""
                const tool = typeof event.tool === "string" ? event.tool : ""
                const stamp =
                  typeof event.time === "string"
                    ? event.time
                    : typeof event.timestamp === "string"
                      ? event.timestamp
                      : ""
                return (
                  <Item
                    key={`${String(event.sequence ?? index)}:${index}`}
                    size="xs"
                    variant="default"
                  >
                    <ItemMedia variant="icon">
                      <Activity />
                    </ItemMedia>
                    <ItemContent className="min-w-0">
                      <ItemTitle className="truncate">{tool || kind}</ItemTitle>
                      <ItemDescription className="truncate">
                        {[
                          phase,
                          stamp &&
                            formatUserTime(stamp, {
                              variant: "dateTimeWithSeconds",
                            }),
                        ]
                          .filter(Boolean)
                          .join(" · ") || "Runtime event"}
                      </ItemDescription>
                    </ItemContent>
                  </Item>
                )
              })}
            </ItemGroup>
          </CardContent>
        </Card>
      ) : null}
    </>
  )
}
