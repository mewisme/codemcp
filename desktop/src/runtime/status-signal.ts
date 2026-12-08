import type { RuntimeStatusSnapshot } from "./status-store"

/**
 * Whether the canonical status snapshot is ready and belongs to exactly this
 * target, run and switch generation. Only then may its revisions drive a
 * refresh; any other snapshot says nothing about the caller's binding.
 */
export function statusSnapshotMatches(
  snapshot: RuntimeStatusSnapshot,
  binding: { targetId?: string; runId?: string; generation?: number }
) {
  return (
    snapshot.phase === "ready" &&
    Boolean(binding.targetId) &&
    Boolean(binding.runId) &&
    snapshot.targetId === binding.targetId &&
    snapshot.runId === binding.runId &&
    snapshot.switchGeneration === binding.generation
  )
}

/**
 * Stable change signal for the selected status targets. It is non-empty
 * whenever the snapshot matches the binding, including when no target matches
 * (an empty collection), so empty->nonempty and removal (tombstone)
 * transitions both change the signal. It is "" when the binding is not ready.
 */
export function statusTargetsSignal(
  snapshot: RuntimeStatusSnapshot,
  binding: { targetId?: string; runId?: string; generation?: number },
  select: (target: RuntimeStatusSnapshot["targets"][string]) => boolean
) {
  if (!statusSnapshotMatches(snapshot, binding)) return ""
  const parts = Object.values(snapshot.targets)
    .filter(select)
    .map(
      (target) =>
        `${target.id}:${target.revision}:${target.generation}:${target.phase}:${target.health}`
    )
    .sort()
  return `ready|${parts.join("|")}`
}
