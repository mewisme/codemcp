/**
 * Why a setting is sent to the gateway. One gateway serves every editor and profile of this user, each with settings of its own, so
 * connecting to it is no decision: on `attach` only what the owner chose here is sent, and the gateway keeps what another open editor
 * chose. `change` follows a changed setting or secret; `force` and `stop` are buttons (connect again, end it).
 */
export type Push = "attach" | "change" | "force" | "stop";

/** Marks a request that is sent only because this window connected. */
export const onAttach = (push: Push): { onAttach?: true } => (push === "attach" ? { onAttach: true } : {});

/** The gateway kept what another open editor chose. */
export const heldElsewhere = (answer: Record<string, unknown>): boolean => answer["heldByAnotherEditor"] === true;

/** Tells the settings the owner chose in this editor from the ones that only have their default value. */
export class OwnSettings {
  private readonly sent = new Set<string>();

  /** The values to send: every chosen one, and the default of one that was chosen earlier in this window and has been reset since. */
  pick(all: Record<string, { value: unknown; chosen: boolean }>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, s] of Object.entries(all)) {
      if (s.chosen) this.sent.add(key);
      if (this.sent.has(key)) out[key] = s.value;
    }
    return out;
  }
}
