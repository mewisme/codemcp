import { describe, expect, it } from "vitest"

import type {
  DesktopConnectionSnapshot,
  RuntimeTargetView,
} from "@/native/runtime"

import { desktopRecovery } from "./recovery"

const connection: DesktopConnectionSnapshot = {
  phase: "connected",
  control_connected: true,
  stream_connected: true,
  reconnect_attempt: 0,
  runtime_replacements: 0,
}
const target = {
  target_id: "target_one",
  kind: "wsl",
  state: "ready",
  recovery: "none",
  degraded: false,
} as RuntimeTargetView

describe("Desktop recovery presentations", () => {
  it("keeps a healthy connected runtime free of recovery warnings", () => {
    expect(desktopRecovery("connected", "", target, connection)).toBeNull()
  })
  it("does not mistake configured Go service prerequisites for native degradation", () => {
    expect(
      desktopRecovery(
        "connected",
        "",
        {
          ...target,
          degraded: true,
          readiness: [
            {
              id: "openai-tunnel",
              label: "OpenAI Tunnel",
              configured: true,
              ready: false,
            },
          ],
          diagnostics: [],
          ownership_conflict: false,
        },
        connection
      )
    ).toBeNull()
  })
  it("routes missing runtime setup and incompatible protocol to Runtime", () => {
    expect(
      desktopRecovery(
        "disconnected",
        "",
        { ...target, recovery: "setup_required" },
        connection
      )?.action
    ).toBe("runtime")
    expect(
      desktopRecovery(
        "degraded",
        "",
        { ...target, state: "incompatible" },
        connection
      )?.action
    ).toBe("runtime")
    expect(
      desktopRecovery("reconnecting", "", target, {
        ...connection,
        reason: "incompatible_protocol",
      })?.message
    ).toContain("incompatible")
  })
  it("does not claim missing trusted executable can be fixed by ordinary setup", () => {
    const recovery = desktopRecovery(
      "disconnected",
      "",
      {
        ...target,
        state: "missing",
        recovery: "prerequisite_required",
        binary_installed: false,
      },
      connection
    )
    expect(recovery?.action).toBe("runtime")
    expect(recovery?.message).toContain("verified CodeMCP runtime executable")
    expect(recovery?.message).not.toContain("initial setup")
  })
  it("distinguishes native host degradation and runtime replacement from a healthy session", () => {
    expect(
      desktopRecovery(
        "connected",
        "",
        {
          ...target,
          degraded: true,
          diagnostics: [
            { code: "native_endpoint_unavailable", retryable: true },
          ],
        },
        connection
      )?.message
    ).toContain("native target diagnostics")
    expect(
      desktopRecovery(
        "connected",
        "",
        {
          ...target,
          degraded: false,
          ownership_conflict: true,
        },
        connection
      )?.message
    ).toContain("ownership conflict")
    expect(
      desktopRecovery("degraded", "", target, connection)?.message
    ).toContain("Go runtime connection is degraded")
    expect(
      desktopRecovery("reconnecting", "", target, {
        ...connection,
        reason: "runtime_replaced",
      })?.message
    ).toContain("replaced")
    expect(
      desktopRecovery("reconnecting", "", target, {
        ...connection,
        reason: "authentication_rejected",
      })?.action
    ).toBe("refresh")
  })

  it("shows bounded native attachment stages and a recovery action", () => {
    const bootstrapping = desktopRecovery(
      "connecting",
      "",
      target,
      {
        ...connection,
        phase: "disconnected",
        control_connected: false,
        stream_connected: false,
      },
      {
        stage: "bootstrapping",
        target_id: target.target_id,
        elapsed_ms: 31000,
        attempt: 2,
      }
    )
    expect(bootstrapping?.message).toContain("Bootstrapping Desktop session")
    expect(bootstrapping?.message).toContain("attempt 2")
    expect(bootstrapping?.action).toBe("runtime")
    expect(
      desktopRecovery(
        "disconnected",
        "Desktop runtime attachment timed out during preparing",
        target,
        connection
      )?.message
    ).toContain("timed out")
  })
})
