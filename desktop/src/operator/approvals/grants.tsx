import { Button } from "@/components/ui/button"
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
  ItemTitle,
} from "@/components/ui/item"
import { ScrollArea } from "@/components/ui/scroll-area"
import type { ApprovalRequest } from "@/lib/api-types"
import { formatUserTime } from "@/lib/user-time"

import { approvalGrantLive } from "./eligibility"

export function ApprovalGrants({
  grants,
  active,
  onRevoke,
}: {
  grants: readonly ApprovalRequest[]
  active: boolean
  onRevoke: (grant: ApprovalRequest) => void
}) {
  const grantRows = (
    <ItemGroup>
      {grants
        .filter((item) => item.runtime_session_grant)
        .slice(0, 100)
        .map((grant) => (
          <Item size="sm" variant="outline" key={grant.id}>
            <ItemContent>
              <ItemTitle className="break-all">
                {grant.title || grant.id}
              </ItemTitle>
              <ItemDescription>
                {grant.workspace_id} · {grant.target_tool || "tool"} ·{" "}
                {grant.grant_expires_at
                  ? formatUserTime(grant.grant_expires_at, {
                      variant: "dateTimeWithSeconds",
                    })
                  : "Runtime scoped"}
                {!approvalGrantLive(grant) &&
                  " · Expired locally; awaiting Go refresh"}
              </ItemDescription>
            </ItemContent>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => onRevoke(grant)}
              disabled={!active || !approvalGrantLive(grant)}
            >
              Revoke…
            </Button>
          </Item>
        ))}
      {grants.length > 100 && (
        <p className="text-xs text-muted-foreground">
          Showing first 100 grants. Use workspace filters to narrow the list.
        </p>
      )}
    </ItemGroup>
  )
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>Runtime session grants</CardTitle>
        <CardDescription>
          Active temporary grants are governed by the Go approval owner.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {!grants.length ? (
          <p className="text-sm text-muted-foreground">No runtime grants.</p>
        ) : grants.length > 3 ? (
          <ScrollArea className="h-36 min-w-0">{grantRows}</ScrollArea>
        ) : (
          grantRows
        )}
      </CardContent>
    </Card>
  )
}
