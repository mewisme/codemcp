import { describe, expect, it } from "vitest"

import type { DesktopDevRestartStatus } from "@/native/dev-restart"
import type { RuntimeTargetView } from "@/native/runtime"

import { systemStatusItems, systemStatusSummary } from "./system-status-model"
import type { TunnelReconnectModel } from "./use-tunnel-reconnect"

const tunnel = {
  available: true,
  busy: false,
  stage: null,
  error: "",
  events: [],
  status: {
    tunnel_enabled: true,
    tunnel_configured: true,
    tunnel_ready: true,
    tunnel_running: true,
  },
  reconnect: async () => {},
} as unknown as TunnelReconnectModel

const target = {
  target_id: "target_main",
  name: "WSL Ubuntu",
  kind: "wsl",
  distribution: "Ubuntu",
  degraded: false,
  ownership_conflict: false,
  readiness: [
    { id: "telegram", label: "Telegram", ready: true, configured: true },
    { id: "optional", label: "Unused", ready: false, configured: false },
  ],
} as RuntimeTargetView

const idle: DesktopDevRestartStatus = { phase: "idle" }

describe("System Center status aggregation", () => {
  it("shows only configured readiness and verified tunnel state", () => {
    const items = systemStatusItems({
      phase: "connected",
      target,
      tunnel,
      restart: idle,
    })
    expect(items.map((item) => item.id)).toEqual([
      "runtime",
      "tunnel",
      "readiness:telegram",
    ])
    expect(systemStatusSummary(items)).toMatchObject({
      label: "Ready",
      tone: "success",
      issues: 0,
    })
  })

  it("keeps an active native rebuild visible even while Go is disconnected", () => {
    const items = systemStatusItems({
      phase: "disconnected",
      target,
      tunnel,
      restart: {
        phase: "building_runtime",
        target_id: "target_main",
        message: "Building Go",
      },
    })
    expect(items.find((item) => item.id === "dev-restart")?.label).toBe(
      "In progress"
    )
    expect(systemStatusSummary(items)).toMatchObject({
      label: "Building",
      tone: "active",
      issues: 1,
    })
  })

  it("counts degraded tunnel and readiness failures without inventing services", () => {
    const items = systemStatusItems({
      phase: "connected",
      target: {
        ...target,
        readiness: [
          { id: "upstream", label: "Upstream", configured: true, ready: false },
        ],
      },
      tunnel: {
        ...tunnel,
        status: {
          ...tunnel.status,
          tunnel_ready: false,
          tunnel_poll_failures: 2,
        },
      } as TunnelReconnectModel,
      restart: idle,
    })
    expect(systemStatusSummary(items)).toMatchObject({
      label: "2 issues",
      issues: 2,
      tone: "warn",
    })
  })

  it("does not claim tunnel health if no tunnel data is present", () => {
    const items = systemStatusItems({
      phase: "connected",
      target,
      tunnel: { ...tunnel, status: null },
      restart: idle,
    })
    expect(items.some((item) => item.id === "tunnel")).toBe(false)
  })
})
