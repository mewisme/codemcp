import {
  OperatorDataTable,
  type OperatorTableColumn,
} from "@/components/display/operator-data-table"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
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
  const filtered = grants.filter((item) => item.runtime_session_grant)
  const rows = filtered.slice(0, 100)
  const columns: Array<OperatorTableColumn<ApprovalRequest>> = [
    {
      id: "grant",
      header: "Grant",
      cell: (grant) => (
        <span className="font-medium break-all">{grant.title || grant.id}</span>
      ),
      sortValue: (grant) => grant.title || grant.id,
    },
    {
      id: "workspace",
      header: "Workspace",
      cell: (grant) => <span className="break-all">{grant.workspace_id}</span>,
      sortValue: (grant) => grant.workspace_id,
    },
    {
      id: "tool",
      header: "Tool",
      cell: (grant) => (
        <span className="break-all">{grant.target_tool || "tool"}</span>
      ),
      sortValue: (grant) => grant.target_tool,
    },
    {
      id: "expires",
      header: "Expiry",
      cell: (grant) => (
        <div className="flex flex-col gap-1">
          <span>
            {grant.grant_expires_at
              ? formatUserTime(grant.grant_expires_at, {
                  variant: "dateTimeWithSeconds",
                })
              : "Runtime scoped"}
          </span>
          {!approvalGrantLive(grant) ? (
            <span className="text-xs text-destructive">
              Expired locally; awaiting Go refresh
            </span>
          ) : null}
        </div>
      ),
      sortValue: (grant) => grant.grant_expires_at || "",
    },
    {
      id: "actions",
      header: "Actions",
      cell: (grant) => (
        <Button
          size="sm"
          variant="destructive"
          onClick={() => onRevoke(grant)}
          disabled={!active || !approvalGrantLive(grant)}
        >
          Revoke…
        </Button>
      ),
    },
  ]
  const grantRows = (
    <>
      <OperatorDataTable
        rows={rows}
        columns={columns}
        getRowId={(grant) => grant.id}
        ariaLabel="Runtime session grants"
        emptyMessage="No runtime grants."
        dense
      />
      {filtered.length > 100 ? (
        <p className="mt-2 text-xs text-muted-foreground">
          Showing first 100 grants. Use workspace filters to narrow the list.
        </p>
      ) : null}
    </>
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
        {grants.length > 3 ? (
          <ScrollArea className="h-36 min-w-0">{grantRows}</ScrollArea>
        ) : (
          grantRows
        )}
      </CardContent>
    </Card>
  )
}
