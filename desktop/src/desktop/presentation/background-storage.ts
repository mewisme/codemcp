import { useEffect, useState } from "react"

import { resolveCanvasBackground } from "./model"

export const LOCAL_CANVAS_BACKGROUND = "local"
export const CANVAS_BACKGROUND_CHANGED = "codemcp-canvas-background-changed"

const DATABASE_NAME = "codemcp-desktop-canvas"
const STORE_NAME = "images"
const BACKGROUND_KEY = "screen-background"
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const SUPPORTED_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/avif",
  "image/gif",
])

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("Local image storage is unavailable in this WebView."))
      return
    }
    const request = indexedDB.open(DATABASE_NAME, 1)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () =>
      reject(request.error ?? new Error("Could not open local image storage."))
  })
}

async function accessBackground(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest
): Promise<unknown> {
  const db = await openDatabase()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode)
      const request = operation(tx.objectStore(STORE_NAME))
      let result: unknown
      request.onsuccess = () => {
        result = request.result
      }
      tx.oncomplete = () => resolve(result)
      tx.onerror = () =>
        reject(tx.error ?? new Error("Could not access the image."))
      tx.onabort = () =>
        reject(tx.error ?? new Error("Image operation cancelled."))
    })
  } finally {
    db.close()
  }
}

export async function saveCanvasBackground(file: File): Promise<void> {
  if (!SUPPORTED_TYPES.has(file.type)) {
    throw new Error("Choose a JPEG, PNG, WebP, AVIF or GIF image.")
  }
  if (file.size === 0 || file.size > MAX_IMAGE_BYTES) {
    throw new Error("Choose an image smaller than 20 MB.")
  }
  await accessBackground("readwrite", (store) =>
    store.put(file, BACKGROUND_KEY)
  )
  window.dispatchEvent(new Event(CANVAS_BACKGROUND_CHANGED))
}

export async function clearCanvasBackground(): Promise<void> {
  await accessBackground("readwrite", (store) => store.delete(BACKGROUND_KEY))
  window.dispatchEvent(new Event(CANVAS_BACKGROUND_CHANGED))
}

async function readCanvasBackground(): Promise<Blob | null> {
  const stored = await accessBackground("readonly", (store) =>
    store.get(BACKGROUND_KEY)
  )
  return stored instanceof Blob ? stored : null
}

/** Keep object URLs short-lived; only the image Blob is persisted across sessions. */
export function useCanvasBackgroundUrl(preference: string): string | null {
  const [localUrl, setLocalUrl] = useState<string | null>(null)
  useEffect(() => {
    if (preference !== LOCAL_CANVAS_BACKGROUND) return
    let disposed = false
    let currentUrl: string | null = null
    const refresh = async () => {
      try {
        const image = await readCanvasBackground()
        if (disposed) return
        const nextUrl = image ? URL.createObjectURL(image) : null
        const previous = currentUrl
        currentUrl = nextUrl
        setLocalUrl(nextUrl)
        if (previous) URL.revokeObjectURL(previous)
      } catch {
        if (!disposed) setLocalUrl(null)
      }
    }
    void refresh()
    window.addEventListener(CANVAS_BACKGROUND_CHANGED, refresh)
    return () => {
      disposed = true
      window.removeEventListener(CANVAS_BACKGROUND_CHANGED, refresh)
      if (currentUrl) URL.revokeObjectURL(currentUrl)
    }
  }, [preference])

  return preference === LOCAL_CANVAS_BACKGROUND
    ? localUrl
    : resolveCanvasBackground(preference)
}
