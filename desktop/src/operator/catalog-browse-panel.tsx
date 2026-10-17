import { AlignLeft, ArrowLeft, Play, Search } from "lucide-react"

import { DetailTabsList } from "@/components/display/detail-tabs-list"
import { JsonViewer } from "@/components/display/json-viewer"
import { StatusBadge } from "@/components/display/status-badge"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"

import { type DesktopCatalogScope, SCOPES } from "./catalog-model"
import type { useCatalogBrowser } from "./catalog-state"

function errorText(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}

export function CatalogBrowsePanel({
  controller,
}: {
  controller: ReturnType<typeof useCatalogBrowser>
}) {
  const {
    scope,
    setScope,
    inspectorTab,
    setInspectorTab,
    rowLimit,
    setRowLimit,
    search,
    setSearch,
    loading,
    setError,
    selected,
    input,
    setInput,
    result,
    busy,
    confirmation,
    setConfirmation,
    pick,
    clearSelection,
    run,
    matching,
    visible,
    counts,
    category,
    executable,
  } = controller
  return (
    <>
      <Card size="sm" className="flex min-h-0 min-w-0 flex-1 flex-col">
        <CardHeader>
          <CardTitle>
            {scope} operations <Badge variant="outline">{visible.length}</Badge>
          </CardTitle>
          <CardDescription>
            {loading
              ? "Loading runtime catalog…"
              : "Each action remains subject to the runtime readiness, authorization, and confirmation policy."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
          <InputGroup>
            <InputGroupAddon>
              <Search />
            </InputGroupAddon>
            <InputGroupInput
              aria-label="Search operations"
              placeholder="Search all operations…"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value)
                setRowLimit(100)
              }}
            />
          </InputGroup>
          <div className="grid min-h-0 min-w-0 flex-1 gap-3 @min-[75rem]/panes:grid-cols-[minmax(10rem,0.65fr)_minmax(0,2.35fr)]">
            <nav
              aria-label="Operation scopes"
              className="flex min-h-0 min-w-0 flex-col gap-1 rounded-lg border p-2"
            >
              <Select
                value={scope}
                onValueChange={(value) => {
                  setScope(value as DesktopCatalogScope | "All")
                  setRowLimit(100)
                }}
              >
                <SelectTrigger
                  aria-label="Operator scope"
                  className="w-full @min-[75rem]/panes:hidden"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="All">
                      All operations ({matching.length})
                    </SelectItem>
                    {SCOPES.map((name) => (
                      <SelectItem key={name} value={name}>
                        {name} ({counts[name]})
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
              <ScrollArea className="hidden min-h-0 min-w-0 flex-1 @min-[75rem]/panes:block">
                <div className="flex flex-col gap-0.5">
                  {(["All", ...SCOPES] as const).map((name) => (
                    <Button
                      key={name}
                      size="sm"
                      variant="ghost"
                      className={`min-w-0 justify-between ${scope === name ? "desktop-selected-surface" : ""}`}
                      onClick={() => {
                        setScope(name)
                        setRowLimit(100)
                      }}
                      aria-current={scope === name ? "page" : undefined}
                    >
                      <span className="truncate">{name}</span>
                      <span className="text-xs text-muted-foreground">
                        {name === "All" ? matching.length : counts[name]}
                      </span>
                    </Button>
                  ))}
                </div>
              </ScrollArea>
            </nav>
            <div className="grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)] gap-3 overflow-hidden @min-[56rem]/panes:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
              <div
                className={cn(
                  "flex min-h-0 min-w-0 flex-col gap-3",
                  selected && "hidden @min-[56rem]/panes:flex"
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium">Operation catalog</span>
                  <Badge variant="secondary">{visible.length} operations</Badge>
                </div>
                <ScrollArea
                  className="min-h-0 min-w-0 flex-1 rounded-lg border [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!"
                  aria-label="Operation list"
                >
                  <div className="flex min-w-0 flex-col gap-1 p-2">
                    {!visible.length && !loading && (
                      <Empty className="py-6">
                        <EmptyHeader>
                          <EmptyTitle>No matching operations</EmptyTitle>
                          <EmptyDescription>
                            Try another scope or search term.
                          </EmptyDescription>
                        </EmptyHeader>
                      </Empty>
                    )}
                    {visible.slice(0, rowLimit).map((operation) => (
                      <Button
                        key={operation.id}
                        variant="ghost"
                        className={`h-auto min-w-0 justify-start px-3 py-2 text-left whitespace-normal ${selected?.id === operation.id ? "desktop-selected-surface" : ""}`}
                        onClick={() => pick(operation)}
                        aria-pressed={selected?.id === operation.id}
                      >
                        <div className="flex w-full min-w-0 items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-col gap-0.5">
                            <span className="text-xs font-medium break-all">
                              {String(
                                operation.presentation.title ?? operation.id
                              )}
                            </span>
                            <span className="font-mono text-xs break-all text-muted-foreground">
                              {operation.id}
                            </span>
                          </div>
                          <div className="flex shrink-0 flex-col items-end gap-1">
                            <Badge variant="outline">
                              {String(
                                operation.presentation.category ??
                                  operation.kind
                              )}
                            </Badge>
                            {!operation.readiness.ready && (
                              <StatusBadge tone="error">
                                Unavailable
                              </StatusBadge>
                            )}
                          </div>
                        </div>
                      </Button>
                    ))}
                    {visible.length > rowLimit && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          setRowLimit((limit) => Math.min(limit + 100, 1024))
                        }
                      >
                        Show more operations ({visible.length - rowLimit}{" "}
                        remaining)
                      </Button>
                    )}
                  </div>
                </ScrollArea>
              </div>
              {selected ? (
                <div
                  className="flex min-h-0 min-w-0 flex-col rounded-lg border"
                  aria-label="Operation inspector"
                >
                  <div className="shrink-0 border-b p-2 @min-[56rem]/panes:hidden">
                    <Button size="sm" variant="ghost" onClick={clearSelection}>
                      <ArrowLeft data-icon="inline-start" /> Back to operations
                    </Button>
                  </div>
                  <ScrollArea
                    aria-label="Operation inspector content"
                    className="min-h-0 min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block! [&_[data-slot=scroll-area-viewport]>div]:w-full!"
                  >
                    <div className="flex min-w-0 flex-col gap-3 p-3">
                      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-col gap-1">
                          <h3 className="text-sm font-semibold break-all">
                            {String(selected.presentation.title ?? selected.id)}
                          </h3>
                          <p className="font-mono text-xs break-all text-muted-foreground">
                            {selected.id}
                          </p>
                        </div>
                        <div className="flex gap-1">
                          <Badge variant="outline">{category}</Badge>
                          <StatusBadge tone={executable ? "success" : "error"}>
                            {executable ? "Available" : "Unavailable"}
                          </StatusBadge>
                        </div>
                      </div>
                      {!selected.readiness.ready ? (
                        <p className="text-sm text-muted-foreground">
                          Runtime reports this operation as unavailable. Inspect
                          its metadata or choose another operation.
                        </p>
                      ) : selected.presentation.input === "protected-secret" ? (
                        <p className="text-sm text-muted-foreground">
                          Protected credentials must be edited through canonical
                          Settings, not this JSON editor.
                        </p>
                      ) : null}
                      <Tabs
                        value={inspectorTab}
                        onValueChange={setInspectorTab}
                        className="min-w-0"
                      >
                        <DetailTabsList>
                          <TabsTrigger value="arguments">Arguments</TabsTrigger>
                          <TabsTrigger value="response">Response</TabsTrigger>
                          <TabsTrigger value="schema">Metadata</TabsTrigger>
                        </DetailTabsList>
                        <TabsContent
                          value="arguments"
                          className="flex min-w-0 flex-col gap-3 pt-3"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs text-muted-foreground">
                              Request arguments · JSON object
                            </span>
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => {
                                try {
                                  setInput(
                                    JSON.stringify(JSON.parse(input), null, 2)
                                  )
                                } catch (cause) {
                                  setError(errorText(cause))
                                }
                              }}
                            >
                              <AlignLeft data-icon="inline-start" /> Format
                            </Button>
                          </div>
                          <Textarea
                            aria-label="Operation JSON input"
                            value={input}
                            onChange={(event) => setInput(event.target.value)}
                            rows={6}
                            className="min-w-0 font-mono text-xs"
                            disabled={
                              selected.presentation.input === "protected-secret"
                            }
                          />
                          <div className="flex justify-end">
                            <Button
                              size="sm"
                              disabled={!executable || busy}
                              onClick={() => void run()}
                            >
                              <Play data-icon="inline-start" />{" "}
                              {category === "read" ? "Read" : "Review and run"}
                            </Button>
                          </div>
                        </TabsContent>
                        <TabsContent value="response" className="min-w-0 pt-3">
                          {result !== null ? (
                            <div
                              aria-label="Operation result"
                              className="min-w-0"
                            >
                              <JsonViewer key={selected.id} value={result} />
                            </div>
                          ) : (
                            <Empty className="py-6">
                              <EmptyHeader>
                                <EmptyTitle>No response yet</EmptyTitle>
                                <EmptyDescription>
                                  Execute the selected operation to inspect its
                                  response.
                                </EmptyDescription>
                              </EmptyHeader>
                            </Empty>
                          )}
                        </TabsContent>
                        <TabsContent value="schema" className="min-w-0 pt-3">
                          <JsonViewer
                            value={{
                              id: selected.id,
                              kind: selected.kind,
                              presentation: selected.presentation,
                              readiness: selected.readiness,
                            }}
                          />
                        </TabsContent>
                      </Tabs>
                    </div>
                  </ScrollArea>
                </div>
              ) : (
                <Empty className="hidden min-h-0 rounded-lg border py-7 @min-[56rem]/panes:flex">
                  <EmptyHeader>
                    <EmptyTitle>Select an operation</EmptyTitle>
                    <EmptyDescription>
                      Inspect arguments, metadata, and runtime response.
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}
            </div>
          </div>
        </CardContent>
      </Card>
      <AlertDialog open={confirmation} onOpenChange={setConfirmation}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm canonical operation</AlertDialogTitle>
            <AlertDialogDescription>
              {selected?.id} can modify runtime state. Review arguments before
              confirming; Go validates authorization and effects.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="min-w-0 rounded-lg border p-2">
            <pre className="max-h-48 font-mono text-xs break-all whitespace-pre-wrap">
              {input}
            </pre>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant={
                selected?.presentation.danger === "destructive"
                  ? "destructive"
                  : "default"
              }
              disabled={busy}
              onClick={() => void run(true)}
            >
              Confirm
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
