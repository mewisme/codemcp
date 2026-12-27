import { sanitizeDiagnostic } from "@codemcp/protocol";

export const WAIT_SETTING = "timeouts.waitSeconds";
/** The setting of 0.5.0 that held the approval timeout alone. */
const FORMER = "approvals.timeoutSeconds";
const DEFAULT_SECONDS = 120;
const MIN_SECONDS = 10;
const MAX_SECONDS = 600;

export interface WaitSettingDeps {
  /** The user-level value of a key below `codemcp.`, also of one the manifest no longer declares. */
  global(key: string): unknown;
  update(key: string, value: number | undefined): Promise<void>;
  log(line: string): void;
}

const valid = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, Math.round(v))) : undefined;

/**
 * `codemcp.timeouts.waitSeconds`: one number for the times CodeMCP waits for the person or for running work. What happens when
 * the time is over is decided where the wait is: the gateway denies an approval and blocks a handoff.
 */
export class WaitSetting {
  /** A former value that could not be stored under the new key; it counts until the next start tries again. */
  private carried: number | undefined;

  constructor(private readonly d: WaitSettingDeps) {}

  seconds(): number {
    return valid(this.d.global(WAIT_SETTING)) ?? this.carried ?? DEFAULT_SECONDS;
  }

  /** Moves a former value to the new key, unless that has one, and removes the former key. Never rejects. */
  async migrate(): Promise<void> {
    const former = this.d.global(FORMER);
    if (former === undefined) return;
    const value = valid(former);
    try {
      if (value !== undefined && this.d.global(WAIT_SETTING) === undefined) {
        this.carried = value;
        await this.d.update(WAIT_SETTING, value);
      }
      await this.d.update(FORMER, undefined);
      this.d.log(`moved codemcp.${FORMER} to codemcp.${WAIT_SETTING}`);
    } catch (e) {
      this.d.log(`could not move codemcp.${FORMER}: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
    }
  }
}
