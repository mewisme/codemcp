// The shell every form editor shares: where the object lives, its title and state, the fields (the only scrolling region) and a
// footer whose main action stays at the right. Review and comparison replace the fields until the person goes back.
import * as React from "react";
import type { EditorPageMessage, EditorState, ReviewRow } from "@/ui/editors/protocol";
import { post } from "@/lib/bridge";
import { t } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { PageDialog } from "@/webview/control-center/page-dialog";
import { FORMS } from "@/webview/editor/kinds";

const send = (m: EditorPageMessage): void => post(m);

function Banner({ tone, title, text }: { tone: string; title: string; text?: string }) {
  return (
    <div className="cm-editor-banner" data-tone={tone} role={tone === "error" ? "alert" : "status"}>
      <strong>{title}</strong>
      {text ? <span>{text}</span> : null}
    </div>
  );
}

function Comparison({ rows }: { rows: ReviewRow[] }) {
  if (rows.length === 0) return null;
  return (
    <table className="cm-editor-compare">
      <thead><tr><th scope="col">{t("web.editor.property")}</th><th scope="col">{t("web.editor.current")}</th><th scope="col">{t("web.editor.proposed")}</th></tr></thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i} data-changed={r.changed === true ? "true" : undefined}><th scope="row">{r.label}</th><td>{r.current}</td><td>{r.proposed}</td></tr>
        ))}
      </tbody>
    </table>
  );
}

/** Moves to the first field on screen that is marked invalid or that the host named; a hidden one is stood in for by `data-reveals`. */
function focusInvalid(root: HTMLElement | null, errors: Record<string, string>): void {
  for (const el of root?.querySelectorAll<HTMLElement>('[aria-invalid="true"], [data-field], [data-reveals]') ?? []) {
    if (el.getAttribute("aria-invalid") === "true" || (el.dataset["field"] ?? "") in errors || el.dataset["reveals"]?.split(" ").some((k) => k in errors)) { el.focus(); return; }
  }
}

/** The page's own copy of the draft: replaced only when the host replaced its (`rev`), so a redraw never undoes typing. */
function useDraft(state: EditorState | undefined): [unknown, (patch: object) => void] {
  const [held, setHeld] = React.useState<{ rev: number; draft: unknown }>({ rev: -1, draft: null });
  const seq = React.useRef(0);
  const replaced = state !== undefined && state.rev !== held.rev;
  const current = replaced ? state.draft : held.draft;
  if (replaced) setHeld({ rev: state.rev, draft: state.draft });
  const latest = React.useRef({ rev: held.rev, draft: current });
  latest.current = { rev: replaced ? state.rev : held.rev, draft: current };
  const change = React.useCallback((patch: object): void => {
    const { rev } = latest.current;
    const next = { ...(latest.current.draft as object), ...patch };
    latest.current = { rev, draft: next };
    setHeld((h) => ({ rev: h.rev, draft: next }));
    send({ type: "editor.draft", seq: ++seq.current, rev, draft: next });
  }, []);
  return [current, change];
}

export function EditorApp({ state }: { state: EditorState | undefined }) {
  const [draft, change] = useDraft(state);
  const body = React.useRef<HTMLDivElement>(null);
  const focus = state?.focus;
  const focusSeq = state?.focusSeq;
  const ready = state !== undefined && state.data !== null;
  React.useEffect(() => {
    if (!ready || focus === undefined) return;
    // A control that reveals a hidden field stands in for it (`data-reveals`).
    const name = CSS.escape(focus);
    body.current?.querySelector<HTMLElement>(`[data-field="${name}"], [data-reveals~="${name}"]`)?.focus();
  }, [ready, focus, focusSeq]);
  const jump = state?.jump;
  React.useEffect(() => { if (jump) focusInvalid(body.current, state.errors); }, [jump]);
  // A review or comparison replaces the fields: the reader starts at its heading, not on whatever button took the old one's place.
  const heading = React.useRef<HTMLHeadingElement>(null);
  const asked = state?.status === "review" || state?.status === "conflict" ? state.status : undefined;
  React.useEffect(() => { if (asked) heading.current?.focus(); }, [asked, state?.review?.token]);
  if (!state) return <p className="cm-editor-loading">{t("web.editor.loading")}</p>;
  const busy = state.status === "busy";
  const Form = FORMS[state.kind];
  return (
    <div className="cm-editor" aria-busy={busy}>
      <PageDialog />
      <header className="cm-editor-head">
        <div className="min-w-0">
          {state.crumb ? <p className="cm-editor-crumb">{state.crumb}</p> : null}
          <h1 ref={heading} tabIndex={-1} className="outline-none">{state.status === "review" && state.review ? state.review.title : state.status === "conflict" ? t("web.editor.changed_title") : state.title}</h1>
        </div>
        <div className="cm-editor-head-actions">
          {state.pending ? <span className="cm-editor-pending" role="status">{t("web.editor.not_applied")}</span> : null}
          <Button type="button" variant="outline" data-key="editor:close" onClick={() => send({ type: "editor.close" })}>{t("web.editor.close")}</Button>
        </div>
      </header>
      <div className="cm-editor-body" ref={body}>
        {state.banner ? <Banner {...state.banner} /> : null}
        {state.status === "gone" ? null : state.status === "review" && state.review ? (
          <>
            {state.review.note ? <p className="cm-editor-note">{state.review.note}</p> : null}
            <Comparison rows={state.review.rows} />
            {state.review.pre !== undefined ? <pre className="cm-editor-diff">{state.review.pre}</pre> : null}
            {state.review.warnings?.map((w, i) => <Banner key={i} {...w} />)}
          </>
        ) : state.status === "conflict" && state.conflict ? (
          <>
            <p className="cm-editor-note">{state.conflict.note ?? t("web.editor.changed_note")}</p>
            <Comparison rows={state.conflict.rows} />
          </>
        ) : Form && ready && draft !== null ? (
          <form noValidate onSubmit={(e) => { e.preventDefault(); if (state.primary.disabled) focusInvalid(body.current, state.errors); else send({ type: "editor.submit" }); }}>
            <Form draft={draft} data={state.data} errors={state.errors} focus={focus} disabled={busy} change={change} action={(id, arg) => send({ type: "editor.action", id, ...(arg === undefined ? {} : { arg }) })} />
          </form>
        ) : state.status === "failed" ? null : <p className="cm-editor-loading">{t("web.editor.loading")}</p>}
      </div>
      {state.status === "gone" ? null : (
        <footer className="cm-editor-foot">
          <p className="cm-editor-footnote">{state.status === "conflict" ? t("web.editor.nothing_written") : state.footnote}</p>
          <div className="cm-editor-actions">
            {state.status === "review" && state.review ? (
              <>
                <Button key="back" type="button" variant="outline" data-key="editor:back" onClick={() => send({ type: "editor.back" })}>{t("web.editor.back")}</Button>
                <Button key="confirm" type="button" data-key="editor:confirm" onClick={() => send({ type: "editor.confirm", token: state.review?.token ?? 0 })}>{state.review.confirmLabel}</Button>
              </>
            ) : state.status === "failed" ? (
              <Button key="retry" type="button" data-key="editor:retry" onClick={() => send({ type: "editor.retry" })}>{t("web.editor.retry")}</Button>
            ) : state.status === "conflict" ? (
              <>
                <Button key="reload" type="button" variant="outline" data-key="editor:reload" onClick={() => send({ type: "editor.resolve", how: "reload" })}>{t("web.editor.take_current")}</Button>
                <Button key="rebase" type="button" data-key="editor:rebase" onClick={() => send({ type: "editor.resolve", how: "rebase" })}>{t("web.editor.keep_mine")}</Button>
              </>
            ) : (
              <>
                {state.pending ? <Button key="discard" type="button" variant="outline" data-key="editor:discard" disabled={busy} onClick={() => send({ type: "editor.discard" })}>{t("web.editor.discard")}</Button> : null}
                <Button key="submit" type="button" data-key="editor:submit" disabled={state.primary.disabled || busy} onClick={() => send({ type: "editor.submit" })}>{busy ? t("web.editor.saving") : state.primary.label}</Button>
              </>
            )}
          </div>
        </footer>
      )}
    </div>
  );
}
