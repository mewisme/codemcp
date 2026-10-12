import { describe, expect, it } from "vitest"
import { toLocalmodeEvents } from "./stream-adapter"
import type { DesktopOperatorStream } from "@/desktop/native/operator"

describe("Localmode runtime adapter", () => {
  it("bounds and filters events without forwarding arbitrary payload fields", () => {
    const stream = {
      events: [
        {
          event: "tool:done",
          time: "2026-10-09T00:00:00Z",
          workspace_id: "a",
          status: "ok",
          secret: "hidden",
          args: { token: "hidden" },
        },
        { event: "tool:start", workspace_id: "b", secret: "hidden" },
      ],
    } as unknown as DesktopOperatorStream
    expect(toLocalmodeEvents(stream, "a")).toEqual([
      {
        id: 0,
        type: "tool:done",
        timestamp: "2026-10-09T00:00:00Z",
        data: { workspace_id: "a", status: "ok" },
      },
    ])
  })
})
