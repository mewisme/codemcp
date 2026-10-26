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
      return (args[0] === "config.list" ? [setting] : setting) as never
    }
    const unbound = createDesktopSetupClient(new DesktopRuntimeClient(invoke))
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
      expectedValue: "39125",
      secretSource: "desktop-protected-input",
    })
    await first.setSetting("transports.http.mcp.port", "", { action: "unset" })

    expect(calls).toEqual([
      [
        "config.list",
        { Prefix: "", Query: "", IncludeCatalog: true, Offset: 0, Limit: 8 },
        false,
        "target_A",
        7,
        "run_A",
      ],
      [
        "config.set",
        {
          Action: "set",
          Key: "transports.http.mcp.port",
          Value: "40125",
          SecretSource: "desktop-protected-input",
          ExpectedValue: "39125",
          CheckExpected: true,
        },
        false,
        "target_B",
        8,
        "run_B",
      ],
      [
        "config.set",
        {
          Action: "unset",
          Key: "transports.http.mcp.port",
          Value: "",
          SecretSource: "desktop-protected-input",
          ExpectedValue: "",
          CheckExpected: false,
        },
        false,
        "target_A",
        7,
        "run_A",
      ],
    ])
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
