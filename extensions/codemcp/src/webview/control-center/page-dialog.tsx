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
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Confirm = Extract<OpenDialog, { kind: "confirm" }>;
type Typed = Extract<OpenDialog, { kind: "input" }>;
type Choose = Extract<OpenDialog, { kind: "choose" }>;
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

/** A text of several sentences reads as one line per sentence, like the lines of the confirmation it replaces. */
function Lines({ text, className, ...rest }: { text: string } & React.ComponentProps<"div">) {
  const parts = text.split(/\n+|(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s !== "");
  return <div {...rest} className={cn("grid gap-1.5 [overflow-wrap:anywhere]", className)}>{parts.map((p, i) => <p key={i} className="m-0">{p}</p>)}</div>;
}

const composing = (e: React.KeyboardEvent): boolean => e.nativeEvent.isComposing || e.keyCode === 229;

function ConfirmDialog({ d }: { d: Confirm }) {
  const answered = React.useRef(false);
  const answer = (accepted: boolean): void => {
    if (answered.current) return;
    answered.current = true;
    send({ type: "dialog.confirm", id: d.id, accepted });
    dismissDialog(d.id);
  };
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) answer(false); }}>
      <AlertDialogContent className={BOX}>
        <AlertDialogHeader className="flex-row items-start gap-4 text-left">
          <Mark tone={d.danger ? "danger" : "info"} />
          <div className="grid min-w-0 gap-2">
            <AlertDialogTitle className={TITLE}>{d.title}</AlertDialogTitle>
            {d.detail !== "" ? <AlertDialogDescription asChild><Lines text={d.detail} className={BODY} /></AlertDialogDescription> : null}
          </div>
        </AlertDialogHeader>
        <AlertDialogFooter className="gap-3">
          {/* Cancel takes the focus first: Enter on a stray open never confirms. */}
          <AlertDialogCancel size="lg" className="min-w-24" onClick={() => answer(false)}>{t("web.control_center.dialog.cancel")}</AlertDialogCancel>
          <AlertDialogAction size="lg" variant={d.danger ? "destructive" : "default"} className={cn("min-w-24", d.danger ? DANGER : EDGE)} onClick={() => answer(true)}>{d.button}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function InputDialog({ d }: { d: Typed }) {
  const [value, setValue] = React.useState(d.value);
  const [busy, setBusy] = React.useState(false);
  const [shown, setShown] = React.useState(false);
  const answered = React.useRef(false);
  const errorId = `${d.id}-error`;
  // The host refused the value: the dialog is usable again.
  React.useEffect(() => { if (d.invalid !== undefined) setBusy(false); }, [d]);
  const cancel = (): void => {
    if (answered.current) return;
    answered.current = true;
    send({ type: "dialog.input", id: d.id, value: null });
    dismissDialog(d.id);
  };
  const submit = (): void => {
    if (busy) return;
    setBusy(true);
    send({ type: "dialog.input", id: d.id, value });
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) cancel(); }}>
      {/* A click outside must not decide anything; only the buttons and Escape end it. Not a <form>: the page is created with forms disabled. */}
      <DialogContent className={BOX} showCloseButton={false} onInteractOutside={(e) => e.preventDefault()}>
        <DialogHeader className="gap-2">
          <DialogTitle className={TITLE}>{d.title}</DialogTitle>
          {d.prompt !== "" ? <DialogDescription asChild><Lines text={d.prompt} className={BODY} /></DialogDescription> : null}
        </DialogHeader>
        <div className="grid gap-2">
          <div className="relative">
            <Input
              className={cn("h-11 text-base", d.password && "pr-11")}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              type={d.password && !shown ? "password" : "text"}
              value={value}
              aria-label={d.title}
              aria-invalid={d.invalid !== undefined}
              aria-describedby={d.invalid !== undefined ? errorId : undefined}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !composing(e)) { e.preventDefault(); submit(); } }}
            />
            {d.password ? (
              <Button type="button" variant="ghost" size="icon-sm" className="absolute top-1/2 right-1.5 -translate-y-1/2" aria-pressed={shown} aria-label={shown ? t("web.control_center.dialog.hide") : t("web.control_center.dialog.show")} onClick={() => setShown(!shown)}>
                {shown ? <EyeOff /> : <Eye />}
              </Button>
            ) : null}
          </div>
          {d.invalid !== undefined ? <p id={errorId} role="alert" className="m-0 flex items-start gap-2 text-sm text-destructive [overflow-wrap:anywhere]"><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />{d.invalid}</p> : null}
        </div>
        <DialogFooter className="gap-3">
          <Button type="button" size="lg" variant="outline" className="min-w-24" onClick={cancel}>{t("web.control_center.dialog.cancel")}</Button>
          <Button type="button" size="lg" className={cn("min-w-24", EDGE)} disabled={busy} onClick={submit}>{t("web.control_center.dialog.ok")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const FILTER_FROM = 7;

/** One of N: a list that the arrow keys walk through, with a filter when it is long. A line without a value is only information. */
function ChooseDialog({ d }: { d: Choose }) {
  const answered = React.useRef(false);
  const list = React.useRef<HTMLDivElement>(null);
  const [query, setQuery] = React.useState("");
  const answer = (index: number | null): void => {
    if (answered.current) return;
    answered.current = true;
    send({ type: "dialog.pick", id: d.id, index });
    dismissDialog(d.id);
  };
  const pickable = d.items.filter((i) => i.separator !== true).length;
  const filtering = pickable >= FILTER_FROM;
  const q = query.trim().toLowerCase();
  const rows = d.items.map((item, index) => ({ item, index })).filter(({ item }) => (item.separator === true ? q === "" : q === "" || `${item.label} ${item.description ?? ""} ${item.detail ?? ""}`.toLowerCase().includes(q)));
  const options = (): HTMLElement[] => Array.from(list.current?.querySelectorAll<HTMLElement>("[data-option]") ?? []);
  const move = (from: number, by: number): void => {
    const all = options();
    all[Math.max(0, Math.min(all.length - 1, from + by))]?.focus();
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) answer(null); }}>
      <DialogContent className={BOX} showCloseButton={false} onInteractOutside={(e) => e.preventDefault()}>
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
                if (e.key === "ArrowDown") { e.preventDefault(); options()[0]?.focus(); }
                else if (e.key === "Enter" && !composing(e)) { e.preventDefault(); const first = rows.find(({ item }) => item.separator !== true); if (first) answer(first.index); }
              }}
            />
          </div>
        ) : null}
        <div ref={list} role="listbox" aria-label={d.title} className="-mx-1 grid max-h-[50vh] gap-1 overflow-y-auto px-1 py-1">
          {rows.map(({ item, index }) => item.separator === true ? (
            <p key={index} className="m-0 px-3 py-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">{item.label}</p>
          ) : (
            <button
              key={index}
              type="button"
              role="option"
              aria-selected={false}
              data-option=""
              autoFocus={!filtering && rows.find(({ item: i }) => i.separator !== true)?.index === index}
              className="grid gap-0.5 rounded-md border border-transparent px-3 py-2.5 text-left outline-none transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:border-ring focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring/30"
              onClick={() => answer(index)}
              onKeyDown={(e) => {
                const at = options().indexOf(e.currentTarget);
                if (e.key === "ArrowDown") { e.preventDefault(); move(at, 1); }
                else if (e.key === "ArrowUp") { e.preventDefault(); if (at === 0 && filtering) (list.current?.previousElementSibling?.querySelector("input"))?.focus(); else move(at, -1); }
                else if (e.key === "Home") { e.preventDefault(); move(0, 0); }
                else if (e.key === "End") { e.preventDefault(); move(options().length - 1, 0); }
              }}
            >
              <span className="flex flex-wrap items-baseline gap-x-2 text-base font-medium [overflow-wrap:anywhere]">{item.label}{item.description !== undefined ? <span className="text-sm font-normal text-muted-foreground">{item.description}</span> : null}</span>
              {item.detail !== undefined ? <span className="text-sm font-normal text-muted-foreground [overflow-wrap:anywhere]">{item.detail}</span> : null}
            </button>
          ))}
        </div>
        <DialogFooter className="gap-3">
          <Button type="button" size="lg" variant="outline" className="min-w-24" onClick={() => answer(null)}>{t("web.control_center.dialog.cancel")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Values shown once (a client secret): each has a Copy button that asks the host to copy it; the page never touches the clipboard. */
function RevealDialog({ d }: { d: Reveal }) {
  const answered = React.useRef(false);
  const [copied, setCopied] = React.useState<number | undefined>();
  const close = (): void => {
    if (answered.current) return;
    answered.current = true;
    send({ type: "dialog.pick", id: d.id, index: null });
    dismissDialog(d.id);
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent className={BOX} showCloseButton={false} onInteractOutside={(e) => e.preventDefault()}>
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
                <Button type="button" variant="outline" className="h-auto self-stretch" onClick={() => { send({ type: "dialog.copy", id: d.id, index: i }); setCopied(i); }}>
                  {copied === i ? <Check /> : <Copy />}
                  {copied === i ? t("web.control_center.dialog.copied") : t("web.control_center.dialog.copy")}
                </Button>
              </div>
            </li>
          ))}
        </ul>
        <DialogFooter className="gap-3">
          <Button type="button" size="lg" className={cn("min-w-24", EDGE)} onClick={close}>{t("web.control_center.dialog.close")}</Button>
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
    case "reveal": return <RevealDialog key={d.id} d={d} />;
  }
}
