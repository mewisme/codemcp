import { describe, expect, it } from "vitest"

import { parseRuntimeError, runtimeErrorDetailLines } from "./runtime-error"

describe("runtime error parsing", () => {
  it("extracts operation, code and retryable from a remote operation error", () => {
    const error = parseRuntimeError(
      "Operation workspace.list: operation input is invalid [code=invalid_argument, retryable=false]"
    )
    expect(error).toEqual({
      message: "operation input is invalid",
      operation: "workspace.list",
      code: "invalid_argument",
      retryable: false,
    })
    expect(runtimeErrorDetailLines(error)).toEqual([
      "Operation: workspace.list",
      "Code: invalid_argument",
      "Retryable: false",
    ])
  })

  it("keeps other errors verbatim without invented details", () => {
    const error = parseRuntimeError("Desktop runtime is not connected")
    expect(error).toEqual({ message: "Desktop runtime is not connected" })
    expect(runtimeErrorDetailLines(error)).toEqual([])
  })
})
