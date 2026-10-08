import {
  createBrowserRouter,
  Navigate,
  type RouteObject,
} from "react-router-dom"
import { App } from "@/App"
import { PageLoading } from "@/components/layout/page-state"
import { navItems, type AdminRouteHandle } from "@/lib/admin-navigation"

function navHandle(id: string, component: string): AdminRouteHandle {
  const item = navItems.find((value) => value.id === id)
  if (!item) throw new Error(`Unknown admin navigation item: ${id}`)
  return { title: item.title, description: item.description, component }
}

export const adminRoutes: RouteObject[] = [
  {
    path: "/",
    element: <App />,
    hydrateFallbackElement: (
      <div className="p-6">
        <PageLoading rows={6} />
      </div>
    ),
    children: [
      { index: true, element: <Navigate replace to="/overview" /> },
      { path: "index.html", element: <Navigate replace to="/overview" /> },
      {
        path: "overview",
        lazy: () =>
          import("@/features/overview/pages/overview").then((module) => ({
            Component: module.OverviewPage,
          })),
        handle: navHandle("overview", "OverviewPage"),
      },
      {
        path: "system",
        lazy: () =>
          import("@/features/system/pages/system").then((module) => ({
            Component: module.SystemPage,
          })),
        handle: navHandle("system", "SystemPage"),
      },
      {
        path: "logs",
        lazy: () =>
          import("@/features/observability/pages/logs").then((module) => ({
            Component: module.LogsPage,
          })),
        handle: navHandle("logs", "LogsPage"),
      },
      {
        path: "integrations",
        lazy: () =>
          import("@/features/integrations/pages/integrations").then(
            (module) => ({
              Component: module.IntegrationsPage,
            })
          ),
        handle: navHandle("integrations", "IntegrationsPage"),
      },
      {
        path: "llm",
        lazy: () =>
          import("@/features/llm/pages/llm").then((module) => ({
            Component: module.LLMPage,
          })),
        handle: navHandle("llm", "LLMPage"),
      },
      {
        path: "workspaces",
        lazy: () =>
          import("@/features/workspaces/pages/workspaces").then((module) => ({
            Component: module.WorkspacesPage,
          })),
        handle: navHandle("workspaces", "WorkspacesPage"),
      },
      {
        path: "prompts",
        lazy: () =>
          import("@/features/prompts/pages/prompts").then((module) => ({
            Component: module.PromptsPage,
          })),
        handle: navHandle("prompts", "PromptsPage"),
      },
      {
        path: "workspaces/:workspaceID",
        lazy: () =>
          import("@/features/workspaces/pages/workspace").then((module) => ({
            Component: module.WorkspaceLayout,
          })),
        handle: {
          title: "Workspace",
          description:
            "Inspect this registered workspace and its workspace-scoped tools.",
        } satisfies AdminRouteHandle,
        children: [
          {
            index: true,
            lazy: () =>
              import("@/features/workspaces/pages/workspace").then(
                (module) => ({
                  Component: module.WorkspaceOverviewPage,
                })
              ),
          },
          {
            path: "context",
            lazy: () =>
              import("@/features/workspaces/pages/workspace").then(
                (module) => ({
                  Component: module.WorkspaceContextPage,
                })
              ),
            handle: {
              title: "Project Context",
              description:
                "Preview the effective instruction context for this workspace.",
              component: "WorkspaceContextPage",
            } satisfies AdminRouteHandle,
          },
          {
            path: "requests",
            lazy: () =>
              import("@/features/workspaces/pages/workspace").then(
                (module) => ({
                  Component: module.WorkspaceRequestsPage,
                })
              ),
            handle: {
              title: "Workspace Requests",
              description:
                "Review control approval requests scoped to this workspace.",
              component: "WorkspaceRequestsPage",
            } satisfies AdminRouteHandle,
          },
          {
            path: "activity",
            lazy: () =>
              import("@/features/workspaces/pages/workspace").then(
                (module) => ({
                  Component: module.WorkspaceActivityPage,
                })
              ),
            handle: {
              title: "Workspace Activity",
              description:
                "Inspect activity and command executions scoped to this workspace.",
              component: "WorkspaceActivityPage",
            } satisfies AdminRouteHandle,
          },
          {
            path: "activity/:executionID",
            lazy: () =>
              import("@/features/workspaces/pages/workspace").then(
                (module) => ({
                  Component: module.WorkspaceExecutionPage,
                })
              ),
            handle: {
              title: "Command Execution",
              description:
                "Inspect one run_command execution and its live output.",
            } satisfies AdminRouteHandle,
          },
          {
            path: "processes",
            lazy: () =>
              import("@/features/workspaces/pages/workspace").then(
                (module) => ({
                  Component: module.WorkspaceProcessesPage,
                })
              ),
            handle: {
              title: "Background Processes",
              description:
                "Inspect and clear finished background processes for this workspace.",
              component: "WorkspaceProcessesPage",
            } satisfies AdminRouteHandle,
          },
          {
            path: "codegraph",
            lazy: () =>
              import("@/features/workspaces/pages/workspace").then(
                (module) => ({
                  Component: module.WorkspaceCodeGraphPage,
                })
              ),
            handle: {
              title: "CodeGraph",
              description:
                "Inspect, initialize, and synchronize this workspace CodeGraph index.",
              component: "WorkspaceCodeGraphPage",
            } satisfies AdminRouteHandle,
          },
        ],
      },
      {
        path: "tools",
        lazy: () =>
          import("@/features/tools/pages/tools").then((module) => ({
            Component: module.ToolsPage,
          })),
        handle: navHandle("tools", "ToolsPage"),
      },
      {
        path: "upstreams",
        lazy: () =>
          import("@/features/servers/pages/servers").then((module) => ({
            Component: module.UpstreamsPage,
          })),
        handle: navHandle("upstreams", "UpstreamsPage"),
      },
      { path: "servers", element: <Navigate replace to="/upstreams" /> },
      {
        path: "tunnel",
        lazy: () =>
          import("@/features/tunnel/pages/tunnel").then((module) => ({
            Component: module.TunnelPage,
          })),
        handle: navHandle("tunnel", "TunnelPage"),
      },
      {
        path: "activity",
        lazy: () =>
          import("@/features/observability/pages/activity").then((module) => ({
            Component: module.ActivityPage,
          })),
        handle: navHandle("activity", "ActivityPage"),
      },
      {
        path: "activity/:callID",
        lazy: () =>
          import("@/features/observability/pages/activity").then((module) => ({
            Component: module.ActivityCallPage,
          })),
        handle: {
          title: "Tool Call",
          description:
            "Inspect one tool call and its complete runtime metadata.",
        } satisfies AdminRouteHandle,
      },
      {
        path: "completions",
        lazy: () =>
          import("@/features/observability/pages/completions").then(
            (module) => ({
              Component: module.CompletionsPage,
            })
          ),
        handle: navHandle("completions", "CompletionsPage"),
      },
      {
        path: "settings",
        lazy: () =>
          import("@/features/settings/pages/settings").then((module) => ({
            Component: module.SettingsPage,
          })),
        handle: navHandle("settings", "SettingsPage"),
      },
      { path: "*", element: <Navigate replace to="/overview" /> },
    ],
  },
]

export function createAdminRouter() {
  return createBrowserRouter(adminRoutes)
}
