/** Whose an entry of a store shared by every caller is: the caller, and the subagent run of it when one made the entry. */
export interface Held {
  caller: string;
  agentId: string | undefined;
}

/**
 * The entry that makes room for a new one of `owner` in a full store: its own oldest, then the oldest of the same caller (its
 * other subagent runs, or its own calls), and another caller's only when this one has none. `items` are oldest first.
 */
export function victimFor<T>(items: Iterable<T>, owner: Held, heldBy: (item: T) => Held): T | undefined {
  let same: T | undefined;
  let any: T | undefined;
  for (const item of items) {
    const by = heldBy(item);
    if (by.caller === owner.caller) {
      if (by.agentId === owner.agentId) return item;
      same ??= item;
    }
    any ??= item;
  }
  return same ?? any;
}
