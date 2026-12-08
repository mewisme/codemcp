import { describe, expect, it } from "vitest"

import type { SettingResult } from "@/lib/api-types"
import {
  DesktopRuntimeClient,
  type DesktopRuntimeInvoke,
} from "@/runtime/runtime-client"

import { createDesktopSetupClient } from "./client"

const setting: SettingResult = {
  Spec: {
    Key: "transports.http.mcp.port",
    Label: "MCP HTTP port",
    Section: "runtime",
    Description: "Port",
    Kind: "int",
    Editable: true,
    Sensitive: false,
    Writable: true,
    Secret: false,
    Clearable: false,
  },
  Value: "40125",
  RuntimeReloaded: true,
}

describe("Desktop Setup runtime session binding", () => {
  it("rejects unbound configuration reads and writes before invoking native operations", async () => {
    const calls: unknown[][] = []
    const invoke: DesktopRuntimeInvoke = async (...args) => {
      calls.push(args)
      return setting as never
    }
    const setup = createDesktopSetupClient(new DesktopRuntimeClient(invoke))

    await expect(setup.settings()).rejects.toThrow("not bound")
    await expect(setup.setSetting("transports.http.mcp.port", "40125")).rejects.toThrow(
      "not bound"
    )
    expect(calls).toHaveLength(0)
  })

  it("captures the initiating target, generation and run for both read and write", async () => {
    const calls: unknown[][] = []
    const invoke: DesktopRuntimeInvoke = async (...args) => {
      calls.push(args)
      if ((args[0] as string) === "config.path")
        return { exists: true, format: "json", file: "config.json", revision: 5 } as never
      return (args[0] === "config.list" ? [setting] : setting) as never
    }
    const mutations: unknown[][] = []
    const receipt = {
      operation: "config.set",
      action: "set",
      settings: [],
      runtime_reloaded: false,
      runtime_sync_pending: false,
      secret_delivered: false,
    }
    const unbound = createDesktopSetupClient(
      new DesktopRuntimeClient(invoke, undefined, async (...args) => {
        mutations.push(args)
        return receipt
      })
    )
    const first = unbound.withRuntimeSession!({
      targetId: "target_A",
      generation: 7,
      runId: "run_A",
    })
    const second = first.withRuntimeSession!({
      targetId: "target_B",
      generation: 8,
      runId: "run_B",
    })

    await expect(first.settings()).resolves.toEqual([setting])
    await second.setSetting("transports.http.mcp.port", "40125", {
      expectedRevision: 9,
    })
    await first.setSetting("transports.http.mcp.port", "", { action: "unset" })

    expect(calls.map((call) => [call[0], call[3], call[4], call[5]])).toEqual([
      ["config.list", "target_A", 7, "run_A"],
      ["config.path", "target_A", 7, "run_A"],
    ])
    expect(mutations).toEqual([
      [
        { targetId: "target_B", generation: 8, runId: "run_B" },
        {
          operation: "config.set",
          action: "set",
          key: "transports.http.mcp.port",
          value: "40125",
          expected_revision: 9,
        },
      ],
      [
        { targetId: "target_A", generation: 7, runId: "run_A" },
        {
          operation: "config.set",
          action: "unset",
          key: "transports.http.mcp.port",
          expected_revision: 5,
        },
      ],
    ])
  })

  it("never sends secrets or arbitrary keys through the generic config.set path", async () => {
    const calls: unknown[][] = []
    const invoke: DesktopRuntimeInvoke = async (...args) => {
      calls.push(args)
      return setting as never
    }
    const mutations: unknown[][] = []
    const client = createDesktopSetupClient(
      new DesktopRuntimeClient(
        invoke,
        { targetId: "target_A", generation: 7, runId: "run_A" },
        async (...args) => {
          mutations.push(args)
          return {
            operation: "config.set",
            action: "rotate",
            settings: [],
            runtime_reloaded: false,
            runtime_sync_pending: false,
            secret_delivered: true,
          }
        }
      )
    )
    await client.setSetting("transports.openai.api_key", "sk-secret", {
      action: "rotate",
    })
    expect(calls.every((call) => call[0] !== "config.set")).toBe(true)
    expect(mutations).toHaveLength(1)
    expect(mutations[0][1]).toEqual({
      operation: "config.set",
      action: "rotate",
      key: "transports.openai.api_key",
    })
  })

  it("does not create a usable session from incomplete native binding", async () => {
    const calls: unknown[][] = []
    const invoke: DesktopRuntimeInvoke = async (...args) => {
      calls.push(args)
      return setting as never
    }
    const client = createDesktopSetupClient(new DesktopRuntimeClient(invoke))
    const stale = client.withRuntimeSession!({
      targetId: "target_A",
      generation: 7,
    })
    await expect(stale.setSetting("transports.http.mcp.port", "40125")).rejects.toThrow(
      "not bound"
    )
    expect(calls).toHaveLength(0)
  })
})
