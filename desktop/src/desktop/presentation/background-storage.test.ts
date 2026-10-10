import { afterEach, describe, expect, it, vi } from "vitest"

import {
  clearCanvasBackground,
  saveCanvasBackground,
} from "./background-storage"

describe("Canvas wallpaper history storage", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("keeps uploaded images under unique keys until an evicted image is removed", async () => {
    const images = new Map<string, Blob>()
    const transaction = () => {
      const tx = {
        oncomplete: undefined as (() => void) | undefined,
        objectStore: () => ({
          put: (file: Blob, key: string) => {
            const request = {
              result: key,
              onsuccess: undefined as (() => void) | undefined,
            }
            queueMicrotask(() => {
              images.set(key, file)
              request.onsuccess?.()
              tx.oncomplete?.()
            })
            return request
          },
          delete: (key: string) => {
            const request = { onsuccess: undefined as (() => void) | undefined }
            queueMicrotask(() => {
              images.delete(key)
              request.onsuccess?.()
              tx.oncomplete?.()
            })
            return request
          },
        }),
      }
      return tx
    }
    vi.stubGlobal("indexedDB", {
      open: () => {
        const db = { transaction, close: vi.fn() }
        const request = {
          result: db,
          onsuccess: undefined as (() => void) | undefined,
        }
        queueMicrotask(() => request.onsuccess?.())
        return request
      },
    })
    vi.stubGlobal("crypto", {
      randomUUID: vi
        .fn()
        .mockReturnValueOnce("00000000-0000-4000-8000-000000000001")
        .mockReturnValueOnce("00000000-0000-4000-8000-000000000002"),
    })

    const first = await saveCanvasBackground(
      new File(["first"], "first.png", { type: "image/png" })
    )
    const second = await saveCanvasBackground(
      new File(["second"], "second.png", { type: "image/png" })
    )
    expect([...images.keys()]).toEqual([first, second])
    expect(first).not.toBe(second)

    await clearCanvasBackground(first)
    expect([...images.keys()]).toEqual([second])
  })
})
