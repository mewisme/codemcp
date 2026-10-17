import type {
  DesktopRuntimeBinding,
  DesktopRuntimeClient,
} from "./runtime-client"
import type { StatusSyncResponse, StatusSyncTarget } from "./status-sync"

export type RuntimeStatusPhase =
  "idle" | "loading" | "ready" | "stale" | "unavailable"

export type RuntimeStatusSnapshot = Readonly<{
  phase: RuntimeStatusPhase
  source: "go-status-sync"
  targetId: string
  switchGeneration: number
  runId: string
  revision: number
  cursor: string
  targets: Readonly<Record<string, StatusSyncTarget>>
  error: string
  sequence: number
}>

const emptyTargets: Readonly<Record<string, StatusSyncTarget>> = Object.freeze(
  {}
)
const initialSnapshot = (
  binding: Readonly<{ targetId: string; generation: number; runId: string }>,
  phase: RuntimeStatusPhase
): RuntimeStatusSnapshot => ({
  phase,
  source: "go-status-sync",
  targetId: binding.targetId,
  switchGeneration: binding.generation,
  runId: binding.runId,
  revision: 0,
  cursor: "",
  targets: emptyTargets,
  error: "",
  sequence: 0,
})

const MAX_PAGES = 350
const LONG_POLL_MS = 15_000
const RETRY_MS = 1_000

function assertSafeStatusResponse(response: StatusSyncResponse) {
  if (response.errors.length)
    throw new Error("Canonical runtime status is not fully available")
  for (const item of response.targets) {
    if (
      !item.id ||
      !item.owner ||
      !item.kind ||
      !item.phase ||
      !item.health ||
      typeof item.ready !== "boolean" ||
      typeof item.stale !== "boolean" ||
      !Number.isSafeInteger(item.revision) ||
      !Number.isSafeInteger(item.generation) ||
      item.revision > response.revision ||
      !Number.isFinite(Date.parse(item.observed_at))
    )
      throw new Error("Canonical runtime status target is invalid")
  }
}

export class RuntimeStatusStore {
  private readonly client: DesktopRuntimeClient
  private readonly binding: Readonly<{
    targetId: string
    generation: number
    runId: string
  }>
  private snapshot: RuntimeStatusSnapshot
  private readonly subscribers = new Set<() => void>()
  private generation = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private wake: (() => void) | null = null
  private active = false

  constructor(client: DesktopRuntimeClient, binding: DesktopRuntimeBinding) {
    if (
      !binding.targetId ||
      binding.targetId.trim() !== binding.targetId ||
      !binding.runId ||
      binding.runId.trim() !== binding.runId ||
      !Number.isSafeInteger(binding.generation) ||
      (binding.generation ?? -1) < 0
    )
      throw new Error("Canonical status store requires a bound Desktop runtime")
    this.client = client
    this.binding = binding as {
      targetId: string
      generation: number
      runId: string
    }
    this.snapshot = initialSnapshot(this.binding, "idle")
  }

  getSnapshot = (): RuntimeStatusSnapshot => this.snapshot

  subscribe = (callback: () => void): (() => void) => {
    this.subscribers.add(callback)
    if (this.subscribers.size === 1) {
      this.active = true
      const generation = ++this.generation
      this.publish(initialSnapshot(this.binding, "loading"))
      void this.run(generation)
    }
    return () => {
      this.subscribers.delete(callback)
      if (this.subscribers.size === 0) this.stop()
    }
  }

  private publish(snapshot: RuntimeStatusSnapshot) {
    this.snapshot = snapshot
    for (const notify of this.subscribers) notify()
  }

  private stop() {
    this.active = false
    ++this.generation
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.wake?.()
    this.wake = null
    this.publish(initialSnapshot(this.binding, "idle"))
  }

  private current(generation: number) {
    return this.active && this.generation === generation
  }

  private async delay(milliseconds: number, generation: number) {
    if (!this.current(generation)) return
    let timer: ReturnType<typeof setTimeout> | null = null
    let wake: (() => void) | null = null
    await new Promise<void>((resolve) => {
      wake = resolve
      this.wake = resolve
      timer = setTimeout(resolve, milliseconds)
      this.retryTimer = timer
    })
    if (timer !== null) clearTimeout(timer)
    if (this.retryTimer === timer) this.retryTimer = null
    if (this.wake === wake) this.wake = null
  }

  private async full(
    generation: number
  ): Promise<RuntimeStatusSnapshot | null> {
    const targets: Record<string, StatusSyncTarget> = {}
    let pageAfter = ""
    let pageCursor = ""
    let first: StatusSyncResponse | null = null
    for (let page = 0; page < MAX_PAGES; page++) {
      const response = await this.client.syncStatus(
        pageAfter ? { page_after: pageAfter, page_cursor: pageCursor } : {}
      )
      if (!this.current(generation)) return null
      assertSafeStatusResponse(response)
      if (
        response.mode !== "full" ||
        (first &&
          (response.revision !== first.revision ||
            response.cursor !== first.cursor))
      )
        throw new Error(
          "Canonical runtime status pages changed; resync required"
        )
      first ??= response
      for (const target of response.targets) {
        if (target.id in targets || (pageAfter && target.id <= pageAfter))
          throw new Error(
            "Canonical runtime status page contains duplicate or unordered targets"
          )
        targets[target.id] = target
      }
      if (!response.next_page) {
        return {
          phase: "ready",
          source: "go-status-sync",
          targetId: this.binding.targetId,
          switchGeneration: this.binding.generation,
          runId: this.binding.runId,
          revision: response.revision,
          cursor: response.cursor,
          targets,
          error: "",
          sequence: this.snapshot.sequence + 1,
        }
      }
      if (pageAfter && response.next_page <= pageAfter)
        throw new Error("Canonical runtime status pagination did not advance")
      pageAfter = response.next_page
      pageCursor = first.cursor
    }
    throw new Error("Canonical runtime status exceeds the bounded page limit")
  }

  private async run(generation: number) {
    let failures = 0
    while (this.current(generation)) {
      try {
        if (this.snapshot.phase !== "ready" || !this.snapshot.cursor) {
          const snapshot = await this.full(generation)
          if (!snapshot || !this.current(generation)) return
          this.publish(snapshot)
          failures = 0
          continue
        }
        const current = this.snapshot
        const response = await this.client.syncStatus({
          since: current.cursor,
          wait_ms: LONG_POLL_MS,
        })
        if (!this.current(generation)) return
        assertSafeStatusResponse(response)
        if (response.resync_required || response.mode !== "delta") {
          if (
            response.mode === "full" &&
            !response.next_page &&
            response.removed.length === 0 &&
            response.revision >= current.revision
          ) {
            const targets: Record<string, StatusSyncTarget> = {}
            for (const item of response.targets) {
              if (item.id in targets)
                throw new Error("Canonical full resync has duplicate targets")
              targets[item.id] = item
            }
            this.publish({
              ...current,
              phase: "ready",
              revision: response.revision,
              cursor: response.cursor,
              targets,
              error: "",
              sequence: current.sequence + 1,
            })
            failures = 0
            continue
          }
          this.publish(initialSnapshot(this.binding, "loading"))
          continue
        }
        if (response.revision < current.revision)
          throw new Error("Canonical runtime status revision regressed")
        if (!response.changed && response.revision === current.revision) {
          failures = 0
          continue
        }
        const targets = { ...current.targets }
        for (const id of response.removed) delete targets[id]
        for (const target of response.targets) targets[target.id] = target
        this.publish({
          ...current,
          phase: "ready",
          revision: response.revision,
          cursor: response.cursor,
          targets,
          error: "",
          sequence: current.sequence + 1,
        })
        failures = 0
      } catch (error) {
        if (!this.current(generation)) return
        const message =
          error instanceof Error
            ? error.message
            : "Canonical status unavailable"
        this.publish({
          ...initialSnapshot(
            this.binding,
            failures === 0 ? "stale" : "unavailable"
          ),
          error: message,
          sequence: this.snapshot.sequence + 1,
        })
        failures++
        await this.delay(
          Math.min(RETRY_MS * 2 ** Math.min(failures - 1, 4), 15_000),
          generation
        )
      }
    }
  }
}
