// What the shell gives the fields of one kind of editor. The page holds the draft; the host has the last word on every value.

export interface EditorFormProps<D, V> {
  draft: D;
  /** The view model the host's adapter loaded. */
  data: V;
  /** Messages by field id, drawn beside the field. */
  errors: Record<string, string>;
  /** The field a deep link last asked for, shown or not. */
  focus?: string | undefined;
  /** A write, review or comparison is in progress: every control is disabled. */
  disabled: boolean;
  /** Applies a change to the draft and sends it to the host. */
  change(patch: Partial<D>): void;
  /** Runs a command of this kind of editor in the host. */
  action(id: string, arg?: string): void;
}
