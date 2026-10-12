import { describe, expect, it } from "vitest"

import { createDiagnosticsCollector, type DiagnosticValues } from "./collector"

describe("transport-neutral diagnostics collector", () => {
  it("accepts independent producers and preserves cross-subsystem context", () => {
    const store = createDiagnosticsCollector()
    const at = 1_800_000
    store.record(
      "desktop.runtime",
      "reconnected",
      { connected: true, duration_ms: 245 },
      at
    )
    store.record("desktop.webview", "bounds-queued", { width: 200 }, at + 100)
    store.captureIncident("desktop.webview", "native-bounds-mismatch", at + 110)
    store.record("desktop.ipc", "acknowledged", { latency_ms: 12 }, at + 200)
    const snapshot = store.snapshot(at + 300)
    expect(snapshot).toMatchObject({
      schema_version: 1,
      producer: "codemcp",
      retention_seconds: 120,
    })
    expect(snapshot.events.map((event) => event.source)).toEqual([
      "desktop.runtime",
      "desktop.webview",
      "desktop.ipc",
    ])
    expect(snapshot.incidents[0].events.map((event) => event.source)).toEqual([
      "desktop.runtime",
      "desktop.webview",
      "desktop.ipc",
    ])
    expect(snapshot.events.map((event) => event.sequence)).toEqual([1, 2, 3])
  })

  it("only exports finite numeric, boolean or null attributes", () => {
    const store = createDiagnosticsCollector()
    store.record("runtime.connection", "sample", {
      success: true,
      retries: 3,
      duration_ms: Number.POSITIVE_INFINITY,
      "unsafe key": 5,
      no_data: null,
      secret: "private-token",
      url: "https://example.test",
    } as unknown as DiagnosticValues)
    const json = JSON.stringify(store.snapshot())
    expect(json).toContain('"success":true')
    expect(json).toContain('"retries":3')
    expect(json).toContain('"no_data":null')
    expect(json).not.toContain("private-token")
    expect(json).not.toContain("example.test")
    expect(json).not.toContain("unsafe key")
    expect(json).not.toContain("Infinity")
    expect(() => store.record("agent_secret_123", "ok", {})).toThrow()
  })

  it("enforces event/incident bounds and exports immutable snapshots", () => {
    const store = createDiagnosticsCollector({
      retentionMs: 2000,
      maxEvents: 3,
      maxIncidents: 2,
      followUpMs: 1000,
    })
    store.record("desktop.runtime", "first", { count: 1 }, 1000)
    store.captureIncident("desktop.runtime", "slow", 1100)
    store.record("desktop.ipc", "second", { count: 2 }, 2000)
    store.record("desktop.runtime", "third", { count: 3 }, 3100)
    store.captureIncident("desktop.runtime", "disconnected", 3200)
    store.record("desktop.runtime", "fourth", { count: 4 }, 3300)
    store.captureIncident("desktop.runtime", "reconnected", 3400)
    const a = store.snapshot(3400)
    expect(a.events.map((item) => item.kind)).toEqual([
      "second",
      "third",
      "fourth",
    ])
    expect(a.incidents).toHaveLength(2)
    expect(a.incidents[0].events.map((item) => item.kind)).toContain("fourth")
    a.events[0].values.count = 999
    a.incidents[0].events[0].values.count = 888
    const b = store.snapshot(3400)
    expect(b.events[0].values.count).toBe(2)
    expect(b.incidents[0].events[0].values.count).not.toBe(888)
    store.clear()
    expect(store.snapshot().events).toEqual([])
    expect(store.snapshot().incidents).toEqual([])
  })

  it("expires incident snapshots along with the live event window", () => {
    const store = createDiagnosticsCollector({ retentionMs: 2_000 })
    store.record("desktop.webview", "sample", { width: 640 }, 10_000)
    store.captureIncident("desktop.webview", "bounds-mismatch", 10_100)
    store.record("desktop.runtime", "recovered", { connected: true }, 10_200)

    expect(store.snapshot(11_900).incidents).toHaveLength(1)
    const expired = store.snapshot(12_201)
    expect(expired.incidents).toEqual([])
    expect(expired.events).toEqual([])
    store.record("desktop.runtime", "heartbeat", { connected: true }, 12_300)
    expect(store.snapshot(12_300).incidents).toEqual([])
  })
})
