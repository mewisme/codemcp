import { beforeEach, describe, expect, it, vi } from "vitest"

import { readDesktopOperationCatalog } from "@/native/operator"
import type {
  DesktopConnectionSnapshot,
  RuntimeTargetView,
} from "@/native/runtime"
import { callIntegration } from "@/operator/integrations/model"
import type { RuntimeStatusSnapshot } from "@/runtime/status-store"

import {
  classifyRuntimeEvidence,
  parseDoctor,
  parseRuntimeServices,
  parseTools,
  readDiagnosticOperations,
  readDiagnostics,
  readServices,
  readTools,
} from "./runtime-diagnostics-model"

vi.mock("@/operator/integrations/model", () => ({ callIntegration: vi.fn() }))
vi.mock("@/native/operator", () => ({ readDesktopOperationCatalog: vi.fn() }))
const gateway = vi.mocked(callIntegration)
const catalog = vi.mocked(readDesktopOperationCatalog)
const binding = {
  targetId: "target-A",
  runId: "run-X",
  generation: 4,
  connected: true,
}

describe("Go diagnostic and tool projection", () => {
  beforeEach(() => {
    gateway.mockReset()
    catalog.mockReset()
  })

  it("restricts doctor output to owner IDs, state, severity and remediation operation names", () => {
    const result = parseDoctor({
      healthy: false,
      warnings: 1,
      errors: 1,
      components: [
        {
          id: "telegram",
          domain: "chat",
          state: "degraded",
          severity: "warning",
          summary: "SECRET_INFORMATION",
          flags: [{ id: "access_token", value: "SECRET_INFORMATION" }],
          remediations: [
            {
              id: "telegram_setup",
              operation: "telegram.setup",
              summary: "SECRET_INFORMATION",
            },
          ],
        },
      ],
    })
    expect(result.checks[0]).toEqual({
      id: "telegram",
      domain: "chat",
      state: "degraded",
      severity: "warning",
      remediations: [{ id: "telegram_setup", operation: "telegram.setup" }],
    })
    expect(JSON.stringify(result)).not.toContain("SECRET_INFORMATION")
    expect(() =>
      parseDoctor({
        healthy: true,
        warnings: 0,
        errors: 0,
        components: [{ id: "x", state: "ready", severity: "info" }],
      })
    ).toThrow(/state/)
  })

  it("never returns tool schemas, unbounded error strings or resource internals", () => {
    const items = parseTools([
      {
        name: "workspace_status",
        title: "Workspace status",
        description: "Inspect a workspace",
        inputSchema: { secret: "DO_NOT_RENDER" },
        outputSchema: { private_path: "/sensitive" },
        annotations: { token: "DO_NOT_RENDER" },
      },
    ])
    expect(items).toEqual([
      {
        name: "workspace_status",
        title: "Workspace status",
        description: "Inspect a workspace",
        workspaceScoped: false,
      },
    ])
    expect(JSON.stringify(items)).not.toContain("DO_NOT_RENDER")
    expect(() => parseTools([{}])).toThrow(/tool/)
  })

  it("sanitizes Go managed service inventory", () => {
    expect(
      parseRuntimeServices({ pid: 302, services: ["telegram", "evil token\n"] })
    ).toEqual({
      pidObserved: true,
      services: ["telegram"],
    })
  })
  it("reads the authenticated runtime service inventory with only safe identifiers and PID evidence", async () => {
    const payload = {
      pid: 3499,
      services: ["tunnel", "telegram", "untrusted secret material"],
      authorization: "DO_NOT_EXPOSE",
      token: "DO_NOT_EXPOSE",
    }
    gateway.mockResolvedValueOnce(payload)
    const actual = await readServices(binding)
    expect(gateway).toHaveBeenCalledExactlyOnceWith(
      binding,
      "runtime.service.list"
    )
    expect(actual).toEqual({
      pidObserved: true,
      services: ["tunnel", "telegram"],
    })
    expect(JSON.stringify(actual)).not.toContain("DO_NOT_EXPOSE")
    gateway.mockRejectedValueOnce(new Error("PRIVATE_UNAUTHORIZED_TOKEN"))
    await expect(readServices(binding)).rejects.toThrow()
    expect(gateway).toHaveBeenCalledTimes(2)
    expect(() => parseRuntimeServices({ services: "wrong type" })).toThrow(
      /service/
    )
  })

  it("read operations are bound to the current target and do not mutate or create tools", async () => {
    gateway.mockResolvedValueOnce({
      healthy: true,
      warnings: 0,
      errors: 0,
      components: [],
    })
    gateway.mockResolvedValueOnce([{ name: "foo" }])
    gateway.mockResolvedValueOnce({ pid: 10, services: ["approval"] })
    expect((await readDiagnostics(binding)).healthy).toBe(true)
    expect((await readTools(binding))[0].name).toBe("foo")
    expect((await readServices(binding)).services).toEqual(["approval"])
    expect(gateway.mock.calls.map((call) => call[1])).toEqual([
      "doctor.read",
      "tools.inventory.read",
      "runtime.service.list",
    ])
    expect(
      gateway.mock.calls.every(
        (call) => call[0] === binding && call.length === 2
      )
    ).toBe(true)
  })

  it("rejects partial catalog and uses matching run/generation to read live eligibility", async () => {
    const page = (operations: unknown[], next_offset?: number) => ({
      version: 1,
      offset: 0,
      total: 2,
      next_offset,
      operations,
    })
    catalog.mockResolvedValueOnce(
      page(
        [
          {
            id: "doctor.read",
            kind: "query",
            risk: "none",
            confirmation: "none",
            readiness: { ready: true },
          },
        ],
        1
      ) as never
    )
    catalog.mockResolvedValueOnce(
      page([
        {
          id: "update.apply",
          kind: "runtime",
          risk: "sensitive",
          confirmation: "required",
          readiness: { ready: false, unavailable_reason: "operation_disabled" },
        },
      ]) as never
    )
    expect(await readDiagnosticOperations(binding)).toEqual([
      {
        id: "doctor.read",
        kind: "query",
        risk: "none",
        confirmation: "none",
        ready: true,
        unavailableReason: "",
      },
      {
        id: "update.apply",
        kind: "runtime",
        risk: "sensitive",
        confirmation: "required",
        ready: false,
        unavailableReason: "operation_disabled",
      },
    ])
    expect(catalog).toHaveBeenCalledWith("target-A", 0, 4, "run-X")
    expect(catalog).toHaveBeenCalledWith("target-A", 1, 4, "run-X")
    await expect(
      readDiagnosticOperations({ ...binding, connected: false })
    ).rejects.toThrow(/unavailable/)
    catalog.mockResolvedValueOnce({ ...page([], undefined), total: 1 } as never)
    await expect(readDiagnosticOperations(binding)).rejects.toThrow(
      /Incomplete/
    )
  })

  it("separates pending Go prerequisite from native, control, stream and status freshness", () => {
    const target = {
      target_id: "target-A",
      ownership_conflict: false,
      diagnostics: [],
      state: "ready",
      readiness: [
        {
          id: "completion-notifications",
          label: "Completion",
          ready: false,
          configured: true,
        },
      ],
    } as unknown as RuntimeTargetView
    const connection = {
      control_connected: true,
      stream_connected: true,
      run_id: "run-X",
    } as DesktopConnectionSnapshot
    const snapshot = {
      source: "go-status-sync",
      phase: "ready",
      targetId: "target-A",
      runId: "run-X",
      revision: 19,
    } as RuntimeStatusSnapshot
    expect(classifyRuntimeEvidence(target, connection, snapshot)).toMatchObject(
      {
        transport: "connected",
        native: "no_native_failure_observed",
        go: "owner_status_current",
        pendingPrerequisites: ["completion-notifications"],
        ownerRevision: 19,
      }
    )
    expect(
      classifyRuntimeEvidence(
        target,
        { ...connection, stream_connected: false },
        snapshot
      ).transport
    ).toBe("event_stream_disconnected")
    expect(
      classifyRuntimeEvidence(
        target,
        { ...connection, stream_connected: false },
        snapshot
      ).go
    ).toBe("status_transport_degraded")
    expect(
      classifyRuntimeEvidence(target, connection, {
        ...snapshot,
        runId: "previous",
      }).go
    ).toBe("status_binding_stale")
  })
})
