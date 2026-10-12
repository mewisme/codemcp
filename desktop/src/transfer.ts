/** Generic, session-bound transfer reader for large canonical Desktop reads.
 * The Go transport enforces quotas and 48 KiB frame limits; every response is
 * validated before it is passed to a consumer such as Workspace Management.
 */
export type RuntimeTransferInvoke = <T>(
  operation: string,
  input?: unknown,
  confirmed?: boolean
) => Promise<T>

export type TransferProgress = (received: number, total: number) => void

const MAX_TRANSFER_CHUNK_BYTES = 24 * 1024
const MAX_TRANSFER_BYTES = 512 * 1024 * 1024 // Matches the Go per-transfer quota.

type TransferOpen = {
  transfer_id: string
  total_bytes: number
  sha256: string
  chunk_bytes: number
}
type TransferChunk = {
  data: string
  next_offset: number
  total_bytes: number
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error("Desktop transfer cancelled")
}

/** Receive one canonical JSON snapshot, verify SHA-256, and release its lease.
 * Requests are sequential, so the consumer supplies backpressure.
 */
export async function readDesktopTransfer(
  invoke: RuntimeTransferInvoke,
  operation: string,
  input: unknown,
  onProgress?: TransferProgress,
  signal?: AbortSignal
): Promise<unknown> {
  throwIfAborted(signal)
  const transfer = await invoke<TransferOpen>("transfer.open", {
    operation,
    input,
  })
  if (
    !transfer ||
    typeof transfer.transfer_id !== "string" ||
    !transfer.transfer_id
  ) {
    throw new Error("Invalid Desktop transfer metadata")
  }
  try {
    throwIfAborted(signal)
    if (
      !Number.isSafeInteger(transfer.total_bytes) ||
      transfer.total_bytes < 1 ||
      transfer.total_bytes > MAX_TRANSFER_BYTES ||
      !Number.isSafeInteger(transfer.chunk_bytes) ||
      transfer.chunk_bytes < 1 ||
      transfer.chunk_bytes > MAX_TRANSFER_CHUNK_BYTES ||
      typeof transfer.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(transfer.sha256)
    ) {
      throw new Error("Invalid Desktop transfer metadata")
    }

    // A single bounded allocation avoids retaining both the original chunks
    // and a second full-size buffer while verifying the snapshot.
    const all = new Uint8Array(transfer.total_bytes)
    const decoder = new TextDecoder("utf-8", { fatal: true })
    let json = ""
    let offset = 0
    while (offset < transfer.total_bytes) {
      throwIfAborted(signal)
      const chunk = await invoke<TransferChunk>("transfer.read", {
        transfer_id: transfer.transfer_id,
        offset,
      })
      throwIfAborted(signal)
      if (
        !chunk ||
        chunk.total_bytes !== transfer.total_bytes ||
        !Number.isSafeInteger(chunk.next_offset) ||
        chunk.next_offset <= offset ||
        chunk.next_offset > transfer.total_bytes ||
        chunk.next_offset - offset > transfer.chunk_bytes ||
        typeof chunk.data !== "string"
      ) {
        throw new Error("Invalid Desktop transfer chunk")
      }
      let binary: string
      try {
        binary = atob(chunk.data)
      } catch {
        throw new Error("Invalid Desktop transfer encoding")
      }
      if (
        binary.length !== chunk.next_offset - offset ||
        btoa(binary) !== chunk.data
      ) {
        throw new Error("Invalid Desktop transfer chunk length or encoding")
      }
      const bytes = Uint8Array.from(binary, (character) =>
        character.charCodeAt(0)
      )
      all.set(bytes, offset)
      json += decoder.decode(bytes, { stream: true })
      offset = chunk.next_offset
      onProgress?.(offset, transfer.total_bytes)
    }
    json += decoder.decode()
    throwIfAborted(signal)

    const subtle = globalThis.crypto?.subtle
    if (!subtle)
      throw new Error("Desktop transfer SHA-256 verification unavailable")
    const digest = await subtle.digest("SHA-256", all)
    const actual = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0")
    ).join("")
    throwIfAborted(signal)
    if (actual !== transfer.sha256) {
      throw new Error("Desktop transfer checksum mismatch")
    }
    return JSON.parse(json) as unknown
  } finally {
    // Safe even after the final chunk auto-releases the lease on Go.
    await invoke("transfer.cancel", {
      transfer_id: transfer.transfer_id,
    }).catch(() => undefined)
  }
}
