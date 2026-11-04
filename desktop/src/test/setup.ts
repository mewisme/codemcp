import "@testing-library/jest-dom/vitest"

import { cleanup } from "@testing-library/react"
import { afterEach, beforeEach, vi } from "vitest"

afterEach(() => cleanup())

const localStorageValues = new Map<string, string>()
const localStorageFallback: Storage = {
  get length() {
    return localStorageValues.size
  },
  clear: () => localStorageValues.clear(),
  getItem: (key) => localStorageValues.get(String(key)) ?? null,
  key: (index) => [...localStorageValues.keys()][index] ?? null,
  removeItem: (key) => localStorageValues.delete(String(key)),
  setItem: (key, value) => localStorageValues.set(String(key), String(value)),
}

function restoreMissingLocalStorage() {
  // Node 26's disabled Web Storage global can shadow jsdom's localStorage.
  if (typeof window.localStorage !== "undefined") return
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: localStorageFallback,
  })
}

restoreMissingLocalStorage()
beforeEach(restoreMissingLocalStorage)

Object.defineProperty(window, "matchMedia", {
  configurable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
})
Object.defineProperty(window, "scrollTo", {
  configurable: true,
  value: vi.fn(),
})

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

Object.defineProperty(globalThis, "ResizeObserver", {
  configurable: true,
  value: ResizeObserverMock,
})
