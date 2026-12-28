// The modal dialogs the host asks for (a confirmation, a typed value, a choice, values to copy) over the page. The host decides what
// is asked and what the answer does; this only shows the question and answers once with the id it was given. Escape, Cancel or
// leaving the page is a No.
//
// Design rules (W3C alertdialog pattern, GNOME HIG, Pajamas "destructive actions"): the title is the question, the body says what
// happens, one sentence per line; Cancel comes first and takes the initial focus of a confirmation, so Enter never confirms by
// accident; a destructive confirmation gets a warning icon and a danger button; a click outside never decides anything; the
// affirmative button of a form can be reached by Enter in the field.
import * as React from "react";
import { Check, CircleAlert, Copy, Eye, EyeOff, Info, KeyRound, Search, TriangleAlert } from "lucide-react";
import { cn } from "cn";
import { t } from "@/lib/i18n";
import { send } from "@/lib/bridge";
import { dismissDialog, useDialog, type OpenDialog } from "@/lib/host-state";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { applicable, detailBlocks, dialogReply, initialChoice, OpenerFocus, type DialogReply, type Focusable } from "@/ui/dialog-controller";
import { DIALOG_INPUT_LIMIT, DIALOG_TEXT_LIMIT } from "@/ui/dialog-types";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Confirm = Extract<OpenDialog, { kind: "confirm" }>;
type Typed = Extract<OpenDialog, { kind: "input" }>;
type Choose = Extract<OpenDialog, { kind: "choose" }>;
type Fields = Extract<OpenDialog, { kind: "fields" }>;
type Reveal = Extract<OpenDialog, { kind: "reveal" }>;

// The Webview root font is about 13px, so the shadcn defaults (text-xs, max-w-sm) are small: bigger type, wider box.
const BOX = "gap-5 p-6 sm:max-w-2xl max-h-[85vh] overflow-y-auto";
const TITLE = "text-lg leading-snug font-semibold";
const BODY = "text-base leading-relaxed text-muted-foreground";
/** High contrast themes draw buttons with a border; elsewhere there is none. */
const EDGE = "border-[var(--vscode-contrastBorder,transparent)]";
const DANGER = "border-destructive/50 bg-destructive/15 font-semibold text-destructive hover:bg-destructive/25";

const TONES = {
  danger: { icon: TriangleAlert, tint: "bg-destructive/10 text-destructive" },
  // The focus colour is visible in every theme (the button colour is black in High Contrast Dark).
  info: { icon: Info, tint: "bg-ring/10 text-ring" },
  secret: { icon: KeyRound, tint: "bg-warning/15 text-warning" },
} as const;

/** The round icon that opens a dialog's header; purely decorative, the title carries the meaning. */
function Mark({ tone }: { tone: keyof typeof TONES }) {
  const { icon: Icon, tint } = TONES[tone];
  return <span aria-hidden="true" className={cn("grid size-10 shrink-0 place-items-center rounded-full", tint)}><Icon className="size-5" /></span>;
}

/** A text of several sentences reads as one line per sentence, like the lines of the confirmation it replaces; a diff stays as written. */
function Lines({ text, className, ...rest }: { text: string } & React.ComponentProps<"div">) {
  return (
    <div {...rest} className={cn("grid gap-1.5 [overflow-wrap:anywhere]", className)}>
      {detailBlocks(text).map((b, i) => b.kind === "diff"
        ? <pre key={i} className="m-0 font-mono whitespace-pre-wrap">{b.lines.join("\n")}</pre>
        : b.lines.map((p, j) => <p key={`${i}.${j}`} className="m-0">{p}</p>))}
    </div>
  );
}

const composing = (e: React.KeyboardEvent): boolean => e.nativeEvent.isComposing || e.keyCode === 229;

const opener = new OpenerFocus();

/** The answer channel of one dialog, and its focus hand-back. Radix only returns focus to its own trigger; these have none. */
function useDialogReply(id: string, kind: OpenDialog["kind"]): { reply: DialogReply; onCloseAutoFocus: (e: Event) => void } {
  const [reply] = React.useState(() => {
    opener.remember(document.activeElement as Focusable | null);
    return dialogReply(id, kind, send, dismissDialog);
  });
  return { reply, onCloseAutoFocus: (e) => { if (opener.restore()) e.preventDefault(); } };
}

/** A click outside decides nothing: it is refused before Radix can close the dialog. */
const outside = (reply: DialogReply) => (e: Event): void => { e.preventDefault(); reply.close("outside"); };

function ConfirmDialog({ d }: { d: Confirm }) {
  const { reply, onCloseAutoFocus } = useDialogReply(d.id, d.kind);
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) reply.close("escape"); }}>
      <AlertDialogContent className={BOX} onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader className="flex-row items-start gap-4 text-left">
          <Mark tone={d.danger ? "danger" : "info"} />
          <div className="grid min-w-0 gap-2">
            <AlertDialogTitle className={TITLE}>{d.title}</AlertDialogTitle>
            {d.detail !== "" ? <AlertDialogDescription asChild><Lines text={d.detail} className={BODY} /></AlertDialogDescription> : null}
          </div>
        </AlertDialogHeader>
        <AlertDialogFooter className="gap-3">
          {/* Cancel takes the focus first: Enter on a stray open never confirms. */}
          <AlertDialogCancel size="lg" className="min-w-24" onClick={() => reply.close("cancel")}>{t("web.control_center.dialog.cancel")}</AlertDialogCancel>
          <AlertDialogAction size="lg" variant={d.danger ? "destructive" : "default"} className={cn("min-w-24", d.danger ? DANGER : EDGE)} onClick={() => reply.accept()}>{d.button}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function InputDialog({ d }: { d: Typed }) {
  const [value, setValue] = React.useState(d.value);
  const [busy, setBusy] = React.useState(false);
  const [shown, setShown] = React.useState(false);
  const { reply, onCloseAutoFocus } = useDialogReply(d.id, d.kind);
  const errorId = `${d.id}-error`;
  // The host refused the value: the dialog is usable again.
  React.useEffect(() => { if (d.invalid !== undefined) setBusy(false); }, [d]);
  const submit = (): void => {
    if (busy) return;
    setBusy(true);
    send({ type: "dialog.input", id: d.id, value });
  };
  // Ordinary text is mirrored to the host: hiding the page destroys it, and the dialog comes back with what was typed.
  const type = (next: string): void => {
    setValue(next);
    if (d.keep) send({ type: "dialog.edit", id: d.id, value: next });
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) reply.close("escape"); }}>
      {/* A click outside must not decide anything; only the buttons and Escape end it. Not a <form>: the page is created with forms disabled. */}
      <DialogContent className={BOX} showCloseButton={false} onInteractOutside={outside(reply)} onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader className="gap-2">
          <DialogTitle className={TITLE}>{d.title}</DialogTitle>
          {d.prompt !== "" ? <DialogDescription asChild><Lines text={d.prompt} className={BODY} /></DialogDescription> : null}
        </DialogHeader>
        <div className="grid gap-2">
          <div className="relative">
            {d.multiline ? (
              <Textarea
                className="max-h-[40vh] min-h-32 text-base"
                autoFocus
                maxLength={DIALOG_TEXT_LIMIT}
                value={value}
                aria-label={d.title}
                aria-invalid={d.invalid !== undefined}
                aria-describedby={d.invalid !== undefined ? errorId : undefined}
                onChange={(e) => type(e.target.value)}
                // Enter is a new line; only the button or Ctrl/Cmd+Enter sends.
                onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !composing(e)) { e.preventDefault(); submit(); } }}
              />
            ) : (
              <Input
                className={cn("h-11 text-base", d.password && "pr-11")}
                autoFocus
                autoComplete="off"
                spellCheck={false}
                maxLength={DIALOG_INPUT_LIMIT}
                type={d.password && !shown ? "password" : "text"}
                value={value}
                aria-label={d.title}
                aria-invalid={d.invalid !== undefined}
                aria-describedby={d.invalid !== undefined ? errorId : undefined}
                onChange={(e) => type(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !composing(e)) { e.preventDefault(); submit(); } }}
              />
            )}
            {d.password ? (
              <Button type="button" variant="ghost" size="icon-sm" className="absolute top-1/2 right-1.5 -translate-y-1/2" aria-pressed={shown} aria-label={shown ? t("web.control_center.dialog.hide") : t("web.control_center.dialog.show")} onClick={() => setShown(!shown)}>
                {shown ? <EyeOff /> : <Eye />}
              </Button>
            ) : null}
          </div>
          {d.invalid !== undefined ? <p id={errorId} role="alert" className="m-0 flex items-start gap-2 text-sm text-destructive [overflow-wrap:anywhere]"><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />{d.invalid}</p> : null}
        </div>
        <DialogFooter className="gap-3">
          <Button type="button" size="lg" variant="outline" className="min-w-24" onClick={() => reply.close("cancel")}>{t("web.control_center.dialog.cancel")}</Button>
          <Button type="button" size="lg" className={cn("min-w-24", EDGE)} disabled={busy} onClick={submit}>{d.submit ?? t("web.control_center.dialog.ok")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Several ordinary fields as one question; the host checks them together and names the one it refuses. */
function FieldsDialog({ d }: { d: Fields }) {
  const [values, setValues] = React.useState(() => d.fields.map((f) => f.value));
  const [busy, setBusy] = React.useState(false);
  const { reply, onCloseAutoFocus } = useDialogReply(d.id, d.kind);
  const errorId = `${d.id}-error`;
  React.useEffect(() => { if (d.invalid !== undefined) setBusy(false); }, [d]);
  const submit = (): void => {
    if (busy) return;
    setBusy(true);
    send({ type: "dialog.fields", id: d.id, values });
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) reply.close("escape"); }}>
      <DialogContent className={BOX} showCloseButton={false} onInteractOutside={outside(reply)} onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader className="gap-2">
          <DialogTitle className={TITLE}>{d.title}</DialogTitle>
          {d.prompt !== "" ? <DialogDescription asChild><Lines text={d.prompt} className={BODY} /></DialogDescription> : null}
        </DialogHeader>
        <div className="grid gap-3">
          {d.fields.map((f, i) => (
            <label key={i} className="grid gap-1.5 text-sm font-medium">
              {f.label}
              <Input
                className="h-11 text-base"
                autoFocus={i === 0}
                autoComplete="off"
                spellCheck={false}
                maxLength={DIALOG_INPUT_LIMIT}
                value={values[i]}
                aria-describedby={d.invalid !== undefined ? errorId : undefined}
                onChange={(e) => {
                  setValues(values.map((v, at) => (at === i ? e.target.value : v)));
                  if (d.keep) send({ type: "dialog.edit", id: d.id, field: i, value: e.target.value });
                }}
                onKeyDown={(e) => { if (e.key === "Enter" && !composing(e)) { e.preventDefault(); submit(); } }}
              />
            </label>
          ))}
          {d.invalid !== undefined ? <p id={errorId} role="alert" className="m-0 flex items-start gap-2 text-sm text-destructive [overflow-wrap:anywhere]"><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />{d.invalid}</p> : null}
        </div>
        <DialogFooter className="gap-3">
          <Button type="button" size="lg" variant="outline" className="min-w-24" onClick={() => reply.close("cancel")}>{t("web.control_center.dialog.cancel")}</Button>
          <Button type="button" size="lg" className={cn("min-w-24", EDGE)} disabled={busy} onClick={submit}>{t("web.control_center.dialog.ok")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const FILTER_FROM = 7;

/**
 * One of N, as full-width radio rows with a filter when the list is long. Selecting a row only marks it; Apply sends it.
 * A line without a value is only information.
 */
function ChooseDialog({ d }: { d: Choose }) {
  const { reply, onCloseAutoFocus } = useDialogReply(d.id, d.kind);
  const list = React.useRef<HTMLDivElement>(null);
  const [query, setQuery] = React.useState("");
  const [selected, setSelected] = React.useState(() => initialChoice(d.items));
  const pickable = d.items.filter((i) => i.separator !== true).length;
  const filtering = pickable >= FILTER_FROM;
  const q = query.trim().toLowerCase();
  const rows = d.items.map((item, index) => ({ item, index })).filter(({ item }) => (item.separator === true ? q === "" : q === "" || `${item.label} ${item.description ?? ""} ${item.detail ?? ""}`.toLowerCase().includes(q)));
  const choosable = rows.filter(({ item }) => item.separator !== true);
  const ready = applicable(selected, choosable);
  const focused = ready ?? choosable[0]?.index;
  return (
    <Dialog open onOpenChange={(open) => { if (!open) reply.close("escape"); }}>
      <DialogContent className={BOX} showCloseButton={false} onInteractOutside={outside(reply)} onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader className="gap-2">
          <DialogTitle className={TITLE}>{d.title}</DialogTitle>
          {d.note !== "" ? <DialogDescription asChild><Lines text={d.note} className={BODY} /></DialogDescription> : null}
        </DialogHeader>
        {filtering ? (
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input
              className="h-11 pl-10 text-base"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              value={query}
              placeholder={t("web.control_center.dialog.filter")}
              aria-label={t("web.control_center.dialog.filter")}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                // Neither key applies anything: they only move into the list.
                if (e.key === "ArrowDown" || (e.key === "Enter" && !composing(e))) { e.preventDefault(); list.current?.querySelector<HTMLElement>(`[data-index="${focused ?? ""}"]`)?.focus(); }
              }}
            />
          </div>
        ) : null}
        <RadioGroup ref={list} aria-label={d.title} value={selected === undefined ? "" : String(selected)} onValueChange={(v) => setSelected(Number(v))} className="-mx-1 max-h-[50vh] gap-0 overflow-y-auto px-1 py-1">
          {rows.map(({ item, index }) => {
            const text = (
              <span className="grid min-w-0 gap-0.5">
                <span className="flex flex-wrap items-baseline gap-x-2 text-base font-medium [overflow-wrap:anywhere]">{item.label}{item.description !== undefined && item.description !== "" ? <span className="text-sm font-normal text-muted-foreground">{item.description}</span> : null}</span>
                {item.detail !== undefined && item.detail !== "" ? <span className="text-sm font-normal text-muted-foreground [overflow-wrap:anywhere]">{item.detail}</span> : null}
              </span>
            );
            return item.separator === true ? (
              <div key={index} className="border-b border-border px-3 py-2 text-muted-foreground last:border-b-0">{text}</div>
            ) : (
              <label key={index} htmlFor={`${d.id}-${index}`} className="flex cursor-pointer items-center gap-3 border-b border-l-2 border-b-border border-l-transparent px-3 py-2.5 transition-colors last:border-b-0 hover:bg-accent/60 has-[:focus-visible]:bg-accent/60 has-[[data-state=checked]]:border-l-ring has-[[data-state=checked]]:bg-accent has-[[data-state=checked]]:text-accent-foreground">
                <RadioGroupItem id={`${d.id}-${index}`} value={String(index)} data-index={index} autoFocus={!filtering && focused === index} />
                {text}
              </label>
            );
          })}
        </RadioGroup>
        <DialogFooter className="gap-3">
          <Button type="button" size="lg" variant="outline" className="min-w-24" onClick={() => reply.close("cancel")}>{t("web.control_center.dialog.cancel")}</Button>
          <Button type="button" size="lg" className={cn("min-w-24", EDGE)} disabled={ready === undefined} onClick={() => { if (ready !== undefined) reply.apply(ready); }}><Check />{d.button ?? t("web.control_center.dialog.apply")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Values shown once (a client secret): each has a Copy button that asks the host to copy it; the page never touches the clipboard. */
function RevealDialog({ d }: { d: Reveal }) {
  // Only the host knows whether the clipboard took the value: nothing says Copied before its answer.
  const copied = d.copied?.ok === true ? d.copied.index : undefined;
  const { reply, onCloseAutoFocus } = useDialogReply(d.id, d.kind);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) reply.close("escape"); }}>
      <DialogContent className={BOX} showCloseButton={false} onInteractOutside={outside(reply)} onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader className="flex-row items-start gap-4 text-left">
          <Mark tone="secret" />
          <div className="grid min-w-0 gap-2">
            <DialogTitle className={TITLE}>{d.title}</DialogTitle>
            {d.note !== "" ? <DialogDescription asChild><Lines text={d.note} className={BODY} /></DialogDescription> : null}
          </div>
        </DialogHeader>
        <ul className="m-0 grid list-none gap-4 p-0">
          {d.items.map((item, i) => (
            <li key={i} className="grid gap-1.5">
              <span className="text-sm font-medium">{item.label}</span>
              <div className="flex items-stretch gap-2">
                <code className="min-w-0 flex-1 rounded-md border border-border bg-muted px-3 py-2 font-mono text-sm leading-relaxed [overflow-wrap:anywhere] select-all">{item.text}</code>
                <Button type="button" variant="outline" className="h-auto self-stretch" onClick={() => send({ type: "dialog.copy", id: d.id, index: i })}>
                  {copied === i ? <Check /> : <Copy />}
                  {copied === i ? t("web.control_center.dialog.copied") : t("web.control_center.dialog.copy")}
                </Button>
              </div>
              {d.copied?.ok === false && d.copied.index === i ? <p role="alert" className="m-0 text-sm text-destructive">{t("web.legacy.control_center.could_not_copy_select_the_text")}</p> : null}
            </li>
          ))}
        </ul>
        <DialogFooter className="gap-3">
          <Button type="button" size="lg" className={cn("min-w-24", EDGE)} onClick={() => reply.close("cancel")}>{t("web.control_center.dialog.close")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Mounted once per page; renders nothing until the host asks a question. */
export function PageDialog() {
  const d = useDialog();
  if (!d) return null;
  // The id keys the dialog, so a new question never inherits the previous one's draft.
  switch (d.kind) {
    case "confirm": return <ConfirmDialog key={d.id} d={d} />;
    case "input": return <InputDialog key={d.id} d={d} />;
    case "choose": return <ChooseDialog key={d.id} d={d} />;
    case "fields": return <FieldsDialog key={d.id} d={d} />;
    case "reveal": return <RevealDialog key={d.id} d={d} />;
  }
}
