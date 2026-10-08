import { useEffect, useState } from "react"
import { ArrowLeft, FolderGit2, RefreshCw } from "lucide-react"
import {
  Link,
  NavLink,
  Outlet,
  useLocation,
  useNavigate,
  useOutletContext,
  useParams,
} from "react-router-dom"
import { CopyButton } from "@/components/display/copy-button"
import { DetailRow } from "@/components/display/detail-row"
import { PageError, PageLoading } from "@/components/layout/page-state"
import { PageHeader } from "@/components/layout/page-header"
import { WorkspaceContext } from "@/components/workspaces/workspace-context"
import { WorkspaceCodeGraph } from "@/components/workspaces/workspace-codegraph"
import {
  WorkspaceExecutionDetail,
  WorkspaceExecutions,
} from "@/components/workspaces/workspace-executions"
import { WorkspaceProcesses } from "@/components/workspaces/workspace-processes"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { RequestsPage } from "@/features/approvals/pages/requests"
import type { Workspace } from "@/lib/runtime-domain"
import { useRuntimeClient } from "@/lib/runtime-client-context"
import { cn } from "@/lib/utils"

type WorkspaceOutletContext = { workspace: Workspace }

export function WorkspaceLayout() {
  const runtime = useRuntimeClient()
  const { workspaceID = "" } = useParams<{ workspaceID: string }>()
  const [workspace, setWorkspace] = useState<Workspace | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState("")

  async function load(refresh = false) {
    if (!workspaceID) return
    if (refresh) setRefreshing(true)
    try {
      setWorkspace(await runtime.workspace(workspaceID))
      setError("")
    } catch (value) {
      setError(errorText(value))
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }

  useEffect(() => {
    let active = true
    if (!workspaceID) return
    void runtime
      .workspace(workspaceID)
      .then((value) => {
        if (active) {
          setWorkspace(value)
          setError("")
        }
      })
      .catch((value) => {
        if (active) setError(errorText(value))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [runtime, workspaceID])

  return (
    <div className="space-y-6">
      <PageHeader
        title="Workspace"
        description={workspace?.path || workspaceID}
        actions={
          <>
            <Button asChild size="sm" variant="outline">
              <Link to="/workspaces">
                <ArrowLeft />
                Workspaces
              </Link>
            </Button>
            <Button
              disabled={refreshing}
              size="sm"
              variant="outline"
              onClick={() => void load(true)}
            >
              <RefreshCw className={refreshing ? "animate-spin" : ""} />
              Refresh
            </Button>
          </>
        }
      />
      <PageError message={error} />
      {loading ? (
        <PageLoading rows={4} />
      ) : workspace ? (
        <>
          <WorkspaceNav workspaceID={workspace.id} />
          <Outlet context={{ workspace } satisfies WorkspaceOutletContext} />
        </>
      ) : null}
    </div>
  )
}

export function WorkspaceOverviewPage() {
  const { workspace } = useWorkspaceContext()
  return (
    <div className="rounded-xl border bg-card">
      <div className="flex items-center gap-3 border-b p-4">
        <div className="flex size-9 items-center justify-center rounded-lg bg-muted">
          <FolderGit2 className="size-4 text-muted-foreground" />
        </div>
        <div className="min-w-0">
          <div className="truncate text-sm font-medium">{workspace.path}</div>
          <div className="font-mono text-xs text-muted-foreground">
            {workspace.id}
          </div>
        </div>
      </div>
      <div className="divide-y px-4">
        <DetailRow label="Path" value={<CopyValue value={workspace.path} />} />
        <DetailRow
          label="Workspace ID"
          value={<CopyValue value={workspace.id} />}
        />
        <DetailRow
          label="Available"
          value={workspace.available === false ? "No" : "Yes"}
        />
        {workspace.error ? (
          <DetailRow label="Availability error" value={workspace.error} />
        ) : null}
        <DetailRow
          label="Allowed directories"
          value={
            workspace.allow_dirs?.length ? (
              <div className="space-y-1">
                {workspace.allow_dirs.map((value) => (
                  <CopyValue key={value} value={value} />
                ))}
              </div>
            ) : (
              "None"
            )
          }
        />
      </div>
    </div>
  )
}

export function WorkspaceContextPage() {
  const { workspace } = useWorkspaceContext()
  return <WorkspaceContext workspaceID={workspace.id} />
}
export function WorkspaceRequestsPage() {
  const { workspace } = useWorkspaceContext()
  return <RequestsPage workspaceID={workspace.id} showHeader={false} />
}
export function WorkspaceActivityPage() {
  const { workspace } = useWorkspaceContext()
  return <WorkspaceExecutions workspaceID={workspace.id} />
}
export function WorkspaceExecutionPage() {
  const { workspace } = useWorkspaceContext()
  const { executionID = "" } = useParams<{ executionID: string }>()
  return (
    <WorkspaceExecutionDetail
      workspaceID={workspace.id}
      executionID={executionID}
    />
  )
}
export function WorkspaceProcessesPage() {
  const { workspace } = useWorkspaceContext()
  return <WorkspaceProcesses workspaceID={workspace.id} />
}
export function WorkspaceCodeGraphPage() {
  const { workspace } = useWorkspaceContext()
  return <WorkspaceCodeGraph workspaceID={workspace.id} />
}

function WorkspaceNav({ workspaceID }: { workspaceID: string }) {
  const base = `/workspaces/${encodeURIComponent(workspaceID)}`
  const navigate = useNavigate()
  const location = useLocation()
  const sections = [
    {
      label: "Overview",
      path: "",
      match: (value: string) => value === "" || value === "/",
    },
    {
      label: "Context",
      path: "/context",
      match: (value: string) => value.startsWith("/context"),
    },
    {
      label: "Requests",
      path: "/requests",
      match: (value: string) => value.startsWith("/requests"),
    },
    {
      label: "Activity",
      path: "/activity",
      match: (value: string) => value.startsWith("/activity"),
    },
    {
      label: "Processes",
      path: "/processes",
      match: (value: string) => value.startsWith("/processes"),
    },
    {
      label: "CodeGraph",
      path: "/codegraph",
      match: (value: string) => value.startsWith("/codegraph"),
    },
  ]
  const relative = location.pathname.slice(base.length)
  const current =
    sections.find((section) => section.match(relative))?.path ?? ""
  return (
    <>
      <div className="md:hidden">
        <NativeSelect
          aria-label="Workspace section"
          className="w-full"
          value={current}
          onChange={(event) => navigate(`${base}${event.target.value}`)}
        >
          {sections.map((section) => (
            <NativeSelectOption key={section.path} value={section.path}>
              {section.label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <ScrollArea className="hidden w-full md:block">
        <div
          aria-label="Workspace sections"
          className="inline-flex h-8 w-max min-w-full items-center rounded-lg bg-muted p-[3px] text-muted-foreground"
          role="tablist"
        >
          <WorkspaceNavLink end label="Overview" to={base} />
          <WorkspaceNavLink label="Context" to={`${base}/context`} />
          <WorkspaceNavLink label="Requests" to={`${base}/requests`} />
          <WorkspaceNavLink label="Activity" to={`${base}/activity`} />
          <WorkspaceNavLink label="Processes" to={`${base}/processes`} />
          <WorkspaceNavLink label="CodeGraph" to={`${base}/codegraph`} />
        </div>
      </ScrollArea>
    </>
  )
}

function WorkspaceNavLink({
  to,
  label,
  end = false,
}: {
  to: string
  label: string
  end?: boolean
}) {
  return (
    <NavLink
      end={end}
      role="tab"
      to={to}
      className={({ isActive }) =>
        cn(
          "inline-flex h-[calc(100%-1px)] flex-1 items-center justify-center rounded-md px-2 py-0.5 text-sm font-medium whitespace-nowrap text-foreground/60 transition-all hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
          isActive && "bg-background text-foreground shadow-sm dark:bg-input/30"
        )
      }
    >
      {label}
    </NavLink>
  )
}

function useWorkspaceContext() {
  return useOutletContext<WorkspaceOutletContext>()
}
function CopyValue({ value }: { value: string }) {
  return (
    <div className="flex min-w-0 items-start gap-1">
      <span className="min-w-0 flex-1 font-mono text-sm break-all">
        {value}
      </span>
      <CopyButton value={value} />
    </div>
  )
}
function errorText(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}
