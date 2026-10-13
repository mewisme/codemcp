import { ChevronDown, CircleAlert, CircleCheck } from "lucide-react"
import { useState } from "react"

import { StatusBadge } from "@/components/display/status-badge"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import type { RuntimeTargetView } from "@/native/runtime"

export function RuntimeReadiness({ readiness, readyCount, allReady, connected }: {
  readiness: RuntimeTargetView["readiness"]
  readyCount: number
  allReady: boolean
  connected: boolean
}) {
  const [detailsOpen, setDetailsOpen] = useState(false)
  return (
    <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <h3 className="text-sm font-medium">Component readiness</h3>
              <p className="text-xs text-muted-foreground">
                {readiness.length
                  ? `${readyCount} of ${readiness.length} components ready`
                  : "No readiness inventory available"}
              </p>
            </div>
            {readiness.length > 0 && (
              <StatusBadge tone={allReady ? "success" : "warn"}>
                {readyCount} / {readiness.length} ready
              </StatusBadge>
            )}
          </div>
          {readiness.length ? (
            <>
              <div
                className="mt-3 h-1.5 overflow-hidden rounded-full bg-muted"
                role="progressbar"
                aria-label="Component readiness"
                aria-valuemin={0}
                aria-valuemax={readiness.length}
                aria-valuenow={readyCount}
              >
                <div
                  className={`h-full rounded-full transition-[width] ${allReady ? "bg-emerald-500" : "bg-amber-500"}`}
                  style={{ width: `${(readyCount / readiness.length) * 100}%` }}
                />
              </div>
              <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {[...readiness]
                  .sort(
                    (a, b) =>
                      Number(b.ready && b.configured && connected) -
                      Number(a.ready && a.configured && connected)
                  )
                  .map((part) => (
                    <div
                      key={part.id}
                      className="flex min-w-0 items-center gap-2 rounded-md border bg-muted/30 px-2.5 py-2"
                      title={`${part.label || part.id}: ${!connected ? "Unavailable" : !part.configured ? "Not configured" : part.ready ? "Ready" : "Pending"}`}
                    >
                      {connected && part.ready && part.configured ? (
                        <CircleCheck className="size-3.5 shrink-0 text-emerald-500" />
                      ) : (
                        <CircleAlert className="size-3.5 shrink-0 text-amber-500" />
                      )}
                      <span className="min-w-0 truncate text-xs font-medium">
                        {part.label || part.id}
                      </span>
                      {(!connected || !part.ready || !part.configured) && (
                        <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
                          {!connected
                            ? "Unavailable"
                            : !part.configured
                              ? "Not configured"
                              : "Pending"}
                        </span>
                      )}
                    </div>
                  ))}
              </div>
              <Collapsible
                open={detailsOpen}
                onOpenChange={setDetailsOpen}
                className="mt-2"
              >
                <CollapsibleTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground"
                  >
                    {detailsOpen ? "Hide details" : "View details"}
                    <ChevronDown
                      className={`size-3.5 transition-transform ${detailsOpen ? "rotate-180" : ""}`}
                    />
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent className="pt-2">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Component</TableHead>
                        <TableHead>Configuration</TableHead>
                        <TableHead className="text-right">Readiness</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {readiness.map((part) => (
                        <TableRow key={part.id}>
                          <TableCell className="font-medium break-all whitespace-normal">
                            {part.label || part.id}
                          </TableCell>
                          <TableCell className="text-muted-foreground">
                            {part.configured ? "Configured" : "Not configured"}
                          </TableCell>
                          <TableCell className="text-right">
                            <StatusBadge
                              tone={
                                !connected
                                  ? "error"
                                  : part.ready && part.configured
                                    ? "success"
                                    : "warn"
                              }
                            >
                              {!connected
                                ? "Unavailable"
                                : part.ready && part.configured
                                  ? "Ready"
                                  : "Pending"}
                            </StatusBadge>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CollapsibleContent>
              </Collapsible>
            </>
          ) : (
            <Empty className="py-5">
              <EmptyHeader>
                <EmptyTitle>No readiness inventory</EmptyTitle>
                <EmptyDescription>
                  Connect a target to inspect runtime components.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
    </>
  )
}
