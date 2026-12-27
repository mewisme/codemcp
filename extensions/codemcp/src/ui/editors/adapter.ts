// The contract one kind of form editor implements. The session owns the lifecycle (drafts, review, conflicts, single submit);
// an adapter only reads its target, decodes its draft and performs the write through the existing host operation.
import type { Route } from "../presentation/actions.js";
import type { DialogSurface } from "../page-dialogs.js";
import type { EditorBanner, EditorKind, EditorTarget, ReviewModel, ReviewRow } from "./protocol.js";

export interface Loaded<D> {
  /** The values as saved now (a create editor: its defaults). */
  draft: D;
  /** Changes whenever what the draft would overwrite changes; compared again just before a write. */
  revision: string;
  /** The view model the page component of this kind renders. */
  data: unknown;
  title: string;
  crumb: string;
}
export type LoadResult<D> = Loaded<D> | { gone: string };

export interface EditorContext<D> {
  /** The draft this tab holds: passed as `origin` when an action opens another editor. */
  draftId?: string;
  target: EditorTarget;
  draft: D;
  loaded: Loaded<D>;
  /** Confirmations, secret input and one-time reveal, shown over this tab (native dialogs once it is gone). */
  dialogs: DialogSurface;
}

export interface SubmitContext<D> extends EditorContext<D> {
  /** The person confirmed the review of exactly this draft. */
  confirmed: boolean;
}

export type Outcome<D> =
  /** Written. The tab closes and `focus` is shown in the Control Center. `created` is handed to the editor that asked. */
  | { type: "done"; focus?: { route: Route; tab?: string; id?: string }; created?: string }
  /** Needs a separate deliberate confirmation; `submit` runs again with `confirmed`. */
  | { type: "review"; review: ReviewModel }
  | { type: "errors"; errors?: Record<string, string>; banner?: EditorBanner }
  /** The person said no in a dialog: the draft stays as it is. */
  | { type: "cancelled" }
  /** Written in part, or the tab now edits something else (a created object). The host reloads and keeps `draft` if given. */
  | { type: "continue"; draft?: D; target?: EditorTarget; banner?: EditorBanner };

/** `banner: null` takes down the one on screen; a reload without `banner` keeps it. */
export interface ActionResult<D> { draft?: D; banner?: EditorBanner | null; reload?: boolean }

export interface Description {
  /** The words of the footer's main button. */
  primary: string;
  /** Why the draft cannot be submitted yet; the button is then disabled. */
  disabled?: boolean;
  footnote?: string;
  errors?: Record<string, string>;
}

export interface EditorAdapter<D = unknown> {
  readonly kind: EditorKind;
  /** The Control Center page that lists this editor's drafts. */
  readonly home: { route: Route; tab?: string };
  /** Two targets with one identity share one document. A create target has no `id`. */
  identity(target: EditorTarget): string;
  /**
   * Names the stored resource a write changes, across editor kinds (`endpoint:<id>`): writes with one key never run at the same
   * time. Default: this kind and identity.
   */
  resourceKey?(target: EditorTarget): string;
  /**
   * What confirming this draft against these values would cover. `impact` holds everything the review tells the person that can
   * change on its own (no clock readings): when it differs, the confirmation is void and `review` is shown anew.
   */
  consent?(draft: D, loaded: Loaded<D>): { impact: string; review: ReviewModel } | undefined;
  load(target: EditorTarget): Promise<LoadResult<D>>;
  /** Strict allowlist of the page's draft: unknown keys, wrong types and anything that may hold a secret are refused. */
  decode(raw: unknown): D | undefined;
  describe(draft: D, loaded: Loaded<D>): Description;
  submit(ctx: SubmitContext<D>): Promise<Outcome<D>>;
  /** What differs between the saved values now and the draft, shown when the target changed under the editor. */
  compare?(current: Loaded<D>, mine: D): ReviewRow[];
  action?(id: string, arg: string | undefined, ctx: EditorContext<D>): Promise<ActionResult<D> | undefined>;
  /** An editor this one opened has created something (a gateway template created from a profile draft). */
  receive?(draft: D, from: EditorKind, created: string): D;
  /** Calls `listener` when the data behind the page changed; the session reloads and keeps the draft. */
  watch?(listener: () => void): { dispose(): void };
}
