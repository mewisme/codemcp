// Recorded source and recorded payloads of a call. The preview may be shortened (folded literals, collapsed long text);
// Copy never is: it takes the whole text, or asks the host for the stored content when the page holds only a part.
import * as React from "react";
import type { Block } from "@/ui/presentation/blocks";
import { send } from "@/lib/bridge";
import { copyText } from "@/lib/copy-text";
import { looksLikeJson } from "@/lib/highlight";
import { t } from "@/lib/i18n";
import { CodeViewer } from "@/components/app/code-viewer";
import { Button } from "@/components/ui/button";

/** Long output starts with this much on screen. */
const COLLAPSED_LINES = 12;
const COLLAPSED_CHARS = 1200;

/** The whole stored content is copied by the host, which also reports the outcome. */
const hostCopy = (target: string) => async (): Promise<undefined> => { send({ type: "action", action: "trace.copyPayload", target }); return undefined; };

/** The first screenful of a long text, or nothing when it is short enough to show whole. */
export function collapsedText(text: string): string | undefined {
  let end = -1;
  for (let line = 0; line < COLLAPSED_LINES; line++) {
    end = text.indexOf("\n", end + 1);
    if (end === -1) break;
  }
  if (end === -1 && text.length <= COLLAPSED_CHARS) return undefined;
  let cut = end === -1 ? COLLAPSED_CHARS : Math.min(end, COLLAPSED_CHARS);
  const last = text.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut--;
  return cut >= text.length ? undefined : `${text.slice(0, cut)}\n…`;
}

export function PayloadBlock({ b }: { b: Extract<Block, { t: "pre" }> }) {
  const [open, setOpen] = React.useState(false);
  const short = b.collapsible === true ? collapsedText(b.text) : undefined;
  const language = looksLikeJson(b.text) ? "json" : "text";
  const copy = b.copy !== undefined ? hostCopy(b.copy) : short !== undefined ? () => copyText(b.text) : undefined;
  return (
    <div className="min-w-0">
      <CodeViewer text={short !== undefined && !open ? short : b.text} title={language === "json" ? `${b.label} · JSON` : b.label} label={b.label} language={language} numbered={false} wrap onCopy={copy} />
      {short !== undefined && (
        <Button type="button" variant="outline" size="sm" data-key="payload:expand" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t("web.code.show_less") : t("web.code.show_all")}
        </Button>
      )}
    </div>
  );
}

export function SourceBlock({ b }: { b: Extract<Block, { t: "source" }> }) {
  const [full, setFull] = React.useState(false);
  const folded = b.preview !== undefined && !full;
  return (
    <div data-slot="code-source" className="min-w-0">
      <CodeViewer
        text={folded ? b.preview! : b.text}
        title={folded ? `${b.title} · ${t("web.code.folded_strings", { count: b.folded })}` : b.title}
        label={b.label}
        language={b.language}
        // A fold joins lines, so a preview's own numbering would not match the source or a traceback.
        numbered={!folded}
        wrap
        onCopy={b.copy !== undefined ? hostCopy(b.copy) : () => copyText(b.text)}
        notes={b.preview === undefined ? undefined : (
          <Button type="button" variant="ghost" size="sm" data-key="source:strings" aria-pressed={full} onClick={() => setFull(!full)}>
            {full ? t("web.code.fold_strings") : t("web.code.show_strings")}
          </Button>
        )}
      />
    </div>
  );
}
