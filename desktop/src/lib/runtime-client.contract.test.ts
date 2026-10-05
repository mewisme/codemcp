import { describe, expect, it } from "vitest"

import {
  DesktopRuntimeClient,
  type DesktopRuntimeInvoke,
} from "@/desktop/runtime-client"
import { AdminHTTPClient } from "@/lib/admin-http-client"
import type {
  RuntimeClient,
  RuntimeOperation,
  RuntimeOperationInput,
  RuntimeOperationOutput,
} from "@/lib/runtime-client"
import type { StatusOverview, Tool, Workspace } from "@/lib/runtime-domain"

const status: StatusOverview = {
  runtime_running: true,
  mcp_http_enabled: false,
  admin_enabled: true,
  tunnel_enabled: true,
  tunnel_configured: true,
  tunnel_running: true,
  tunnel_ready: true,
  telegram_enabled: false,
  telegram_configured: false,
  telegram_running: false,
  telegram_healthy: false,
  telegram_topics_enabled: false,
  telegram_topics_supported: false,
  telegram_topics_effective: false,
  telegram_topics_store_healthy: false,
  telegram_topics_repairing: false,
  logs_mini_app_enabled: false,
  logs_mini_app_available: false,
  logs_mini_app_effective: false,
  typesafe_enabled: false,
  typesafe_configured: false,
  typesafe_available: false,
  semantic_approval_enabled: false,
  semantic_approval_effective: false,
}
const workspace: Workspace = {
  id: "ws_contract",
  path: "/projects/contract",
  allow_dirs: [],
  available: true,
}
const tools: Tool[] = [
  {
    name: "workspace_context",
    description: "Read project context",
    annotations: { readOnlyHint: true },
  },
]
const doctor = { healthy: true }
const about = { version: "test" }

const byPath = new Map<string, unknown>([
  ["/api/status", status],
  ["/api/doctor", doctor],
  ["/api/about", about],
  ["/api/workspaces", [workspace]],
  ["/api/workspaces/ws_contract", workspace],
  ["/api/tools", tools],
])

const byOperation = new Map<RuntimeOperation, unknown>([
  ["status.overview", status],
  ["doctor.read", doctor],
  ["version.about", about],
  ["workspace.list", [workspace]],
  ["workspace.show", workspace],
  ["tools.inventory.read", tools],
])

async function expectSharedContract(client: RuntimeClient) {
  await expect(client.status()).resolves.toEqual(status)
  await expect(client.doctor()).resolves.toEqual(doctor)
  await expect(client.about()).resolves.toEqual(about)
  await expect(client.workspaces()).resolves.toEqual([workspace])
  await expect(client.workspace(workspace.id)).resolves.toEqual(workspace)
  await expect(client.tools()).resolves.toEqual(tools)
}

describe("RuntimeClient cross-adapter contract", () => {
  it("preserves the same shared domain results through Browser Admin HTTP", async () => {
    const calls: Array<{ path: string; method: string }> = []
    const client = new AdminHTTPClient(
      async <T>(path: string, init?: RequestInit) => {
        calls.push({ path, method: init?.method ?? "GET" })
        if (!byPath.has(path)) throw new Error(`unexpected Admin path: ${path}`)
        return byPath.get(path) as T
      }
    )

    await expectSharedContract(client)

    expect(calls).toEqual([
      { path: "/api/status", method: "GET" },
      { path: "/api/doctor", method: "GET" },
      { path: "/api/about", method: "GET" },
      { path: "/api/workspaces", method: "GET" },
      { path: "/api/workspaces/ws_contract", method: "GET" },
      { path: "/api/tools", method: "GET" },
    ])
  })

  it("preserves the same shared domain results through canonical Desktop operations", async () => {
    const calls: Array<{
      operation: RuntimeOperation
      input: unknown
      confirmed: boolean
    }> = []
    const invoke: DesktopRuntimeInvoke = async <K extends RuntimeOperation>(
      operation: K,
      input: RuntimeOperationInput<K>,
      confirmed = false
    ): Promise<RuntimeOperationOutput<K>> => {
      calls.push({ operation, input, confirmed })
      if (!byOperation.has(operation))
        throw new Error(`unexpected Desktop operation: ${operation}`)
      return byOperation.get(operation) as RuntimeOperationOutput<K>
    }
    const client = new DesktopRuntimeClient(invoke)

    await expectSharedContract(client)

    expect(calls).toEqual([
      { operation: "status.overview", input: undefined, confirmed: false },
      { operation: "doctor.read", input: undefined, confirmed: false },
      { operation: "version.about", input: undefined, confirmed: false },
      { operation: "workspace.list", input: undefined, confirmed: false },
      {
        operation: "workspace.show",
        input: { ID: "ws_contract" },
        confirmed: false,
      },
      { operation: "tools.inventory.read", input: undefined, confirmed: false },
    ])
  })
})
