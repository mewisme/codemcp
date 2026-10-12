import { describe, expect, it } from "vitest"

import type { ActivityEvent } from "./model"
import {
  publicActivityEvent,
  publicInspectorJson,
  publicToolCallPayload,
  toolCallArguments,
} from "./public-json"
import { activityRecords } from "./records"

const event: ActivityEvent = {
  version: 1,
  run_id: "run_1",
  sequence: 1,
  time: "2026-10-09T02:21:00Z",
  level: "info",
  kind: "tool_call",
  event: "tool.call.started",
  message: "Call started",
  call_id: "call_7",
  tool: "project_context",
  fields: [
    { key: "source", value: "mcp" },
    { key: "api_key", value: "NEVER_EXPOSE" },
    { key: "call_id", value: "private", visibility: "debug" },
    { key: "result_type", value: { secret: "NEVER_EXPOSE" } },
  ],
}

describe("public Activity inspector JSON", () => {
  it("projects only public primitives from journal fields", () => {
    const safe = publicActivityEvent(event)
    expect(safe).toHaveProperty("fields", [{ key: "source", value: "mcp" }])
    expect(JSON.stringify(safe)).not.toContain("NEVER_EXPOSE")
    expect(JSON.stringify(safe)).not.toContain("api_key")
  })

  it("preserves ordered lifecycle steps and canonical redacted request/response separately", () => {
    const steps = activityRecords(
      [event, { ...event, sequence: 2, status: "ok", phase: "finish" }],
      true
    )
    expect(steps).toHaveLength(1)
    const raw = publicInspectorJson(steps[0], {
      request: { token: "<redacted>" },
      response: { done: true },
      diagnostic: { redacted: true },
    })
    expect(raw.lifecycle as unknown[]).toHaveLength(2)
    expect(raw.canonical_tool_detail).toEqual({
      request: { token: "<redacted>" },
      response: { done: true },
      diagnostic: { redacted: true },
    })
    expect(JSON.stringify(raw)).not.toContain("NEVER_EXPOSE")
  })

  it("makes full canonical request arguments and response primary, preserving the request envelope", () => {
    const argumentsValue = {
      workspace_id: "ws_a",
      operation: "project_context",
      filters: ["activity", "tools"],
      nested: { retries: 2, labels: ["a", "b"] },
    }
    const request = { tool: "project_context", arguments: argumentsValue }
    const response = {
      accepted: true,
      content: [
        { type: "text", text: "This is the full available response." },
        { type: "json", value: { ok: true } },
      ],
    }
    const payload = publicToolCallPayload({
      request,
      response,
      diagnostic: { redacted: true },
    })
    expect(payload).toEqual({
      arguments: argumentsValue,
      request,
      response,
      diagnostic: { redacted: true },
    })
    expect(payload).not.toHaveProperty("event")
    expect(payload).not.toHaveProperty("lifecycle")
    expect(payload).not.toHaveProperty("canonical_tool_detail")
  })

  it("reads nested MCP params and request.arguments exactly as in the TUI", () => {
    const args = { command: "echo ok", cwd: "/project" }
    expect(toolCallArguments({ params: { arguments: args } })).toEqual(args)
    expect(toolCallArguments({ request: { arguments: args } })).toEqual(args)
    expect(toolCallArguments({ operation: "custom", payload: args })).toEqual({
      operation: "custom",
      payload: args,
    })
    expect(
      publicToolCallPayload({ error: { classification: "error" } })
    ).toEqual({
      error: { classification: "error" },
    })
  })
})
