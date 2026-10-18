import { beforeEach, describe, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import {
  formForServer,
  mutateUpstream,
  sanitizedServer,
  saveUpstream,
  type UpstreamBinding,
} from "./model"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))

const dispatch = vi.mocked(invokeDesktopRuntimeOperation)
const binding: UpstreamBinding = {
  targetId: "target-a",
  runId: "run-a",
  generation: 3,
  connected: true,
}
const rawServer = {
  id: "docs",
  name: "Docs",
  transport: "http" as const,
  enabled: true,
  url: "https://user:password@example.com/mcp?api_key=secret",
  headers: { Authorization: "Bearer secret" },
  env: { SECRET: "secret" },
  auth: { type: "oauth", scope: "read" },
}
const token = "f".repeat(64)
const snapshot = sanitizedServer(rawServer)

describe("upstream Go-owned atomic preconditions", () => {
  beforeEach(() => dispatch.mockReset())

  it.each([
    ["absent", undefined],
    ["malformed", "not-a-valid-token"],
    ["expired or rejected by Go", ""],
  ])(
    "does not dispatch mutations when precondition is %s",
    async (_case, value) => {
      for (const operation of [
        "configure",
        "enable",
        "disable",
        "remove",
      ] as const) {
        dispatch.mockReset()
        dispatch.mockResolvedValueOnce({
          ...rawServer,
          ...(value === undefined ? {} : { expected_fingerprint: value }),
        })
        const action =
          operation === "configure"
            ? saveUpstream(
                binding,
                { ...formForServer(snapshot), name: "Renamed" },
                snapshot
              )
            : mutateUpstream(binding, snapshot, operation)

        await expect(action).rejects.toThrow(/precondition/)
        expect(dispatch).toHaveBeenCalledExactlyOnceWith(
          "upstream.server.show",
          { id: "docs" },
          false,
          "target-a",
          3,
          "run-a"
        )
      }
    }
  )

  it("never exposes owner precondition, headers, env, credentials or query tokens in sanitized views", () => {
    const view = sanitizedServer({
      ...rawServer,
      expected_fingerprint: token,
    })
    const serialized = JSON.stringify(view)
    for (const sensitive of [
      "expected_fingerprint",
      token,
      "Authorization",
      "SECRET",
      "secret",
      "password",
      "api_key",
      "user",
    ]) {
      expect(serialized).not.toContain(sensitive)
    }
    expect(view.url).toBe("https://example.com/mcp")
    expect(view.headers).toBeUndefined()
    expect(view.env).toBeUndefined()
  })

  it("uses fresh Go precondition and current runtime binding for each operation", async () => {
    const nextBinding: UpstreamBinding = {
      targetId: "target-b",
      runId: "run-b",
      generation: 8,
      connected: true,
    }
    dispatch.mockResolvedValueOnce({
      ...rawServer,
      expected_fingerprint: token,
    })
    dispatch.mockResolvedValueOnce({ id: "docs", enabled: false })

    await mutateUpstream(nextBinding, snapshot, "disable")

    expect(dispatch).toHaveBeenNthCalledWith(
      1,
      "upstream.server.show",
      { id: "docs" },
      false,
      "target-b",
      8,
      "run-b"
    )
    expect(dispatch).toHaveBeenNthCalledWith(
      2,
      "upstream.server.disable",
      { id: "docs", ExpectedFingerprint: token },
      true,
      "target-b",
      8,
      "run-b"
    )
  })

  it("does not dispatch mutation if current Go state differs from selected sanitized snapshot", async () => {
    dispatch.mockResolvedValueOnce({
      ...rawServer,
      name: "Updated elsewhere",
      expected_fingerprint: token,
    })
    await expect(mutateUpstream(binding, snapshot, "remove")).rejects.toThrow(
      /changed/
    )
    expect(dispatch).toHaveBeenCalledTimes(1)
  })
})
