import { describe, expect, it } from "vitest"

import type { ApprovalRequest } from "@/lib/api-types"

import {
  approvalCanRequestSimilarGrant,
  approvalGrantLive,
  approvalPendingLive,
} from "./eligibility"

const request = {
  id: "req_a",
  title: "Review",
  status: "pending",
  workspace_id: "ws_a",
  target_tool: "run_command",
  command: "git status",
  created_at: "",
  expires_at: "",
} as ApprovalRequest

describe("Go approval deadline and grant presentation gates", () => {
  const now = Date.parse("2026-10-17T00:00:00Z")
  it("allows only live pending requests and declines malformed deadlines", () => {
    expect(approvalPendingLive(request, now)).toBe(true)
    expect(
      approvalPendingLive(
        { ...request, expires_at: "2026-10-16T00:00:00Z" },
        now
      )
    ).toBe(false)
    expect(
      approvalPendingLive({ ...request, expires_at: "invalid" }, now)
    ).toBe(false)
    expect(approvalPendingLive({ ...request, status: "expired" }, now)).toBe(
      false
    )
  })
  it("does not infer broad grants for destructive or non-command requests", () => {
    expect(approvalCanRequestSimilarGrant(request)).toBe(true)
    expect(
      approvalCanRequestSimilarGrant({ ...request, target_tool: "config_set" })
    ).toBe(false)
    expect(approvalCanRequestSimilarGrant({ ...request, command: "" })).toBe(
      false
    )
    expect(
      approvalCanRequestSimilarGrant({ ...request, status: "approved" })
    ).toBe(false)
  })
  it("blocks locally expired grants and keeps Go the final authority", () => {
    expect(
      approvalGrantLive({ ...request, runtime_session_grant: true }, now)
    ).toBe(true)
    expect(
      approvalGrantLive(
        {
          ...request,
          runtime_session_grant: true,
          grant_expires_at: "2026-10-16T00:00:00Z",
        },
        now
      )
    ).toBe(false)
    expect(approvalGrantLive(request, now)).toBe(false)
  })
})
