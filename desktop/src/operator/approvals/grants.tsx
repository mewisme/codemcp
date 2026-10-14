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
import type { ApprovalRequest } from "@/lib/api-types"
import { formatUserTime } from "@/lib/user-time"

export function ApprovalGrants({
  grants,
  active,
  onRevoke,
}: {
  grants: readonly ApprovalRequest[]
  active: boolean
  onRevoke: (grant: ApprovalRequest) => void
}) {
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
        ) : (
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
                      {grant.workspace_id} ·{" "}
                      {grant.grant_expires_at
                        ? formatUserTime(grant.grant_expires_at, {
                            variant: "dateTimeWithSeconds",
                          })
                        : "Runtime scoped"}
                    </ItemDescription>
                  </ItemContent>
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => onRevoke(grant)}
                    disabled={!active}
                  >
                    Revoke…
                  </Button>
                </Item>
              ))}
          </ItemGroup>
        )}
      </CardContent>
    </Card>
  )
}
