import * as React from "react";
import { cn } from "cn";
import { t } from "@/lib/i18n";
import { copyText } from "@/lib/copy-text";
import { HIGHLIGHT_LIMIT, lines, tokenize, type Language } from "@/lib/highlight";
import { diffRows, type DiffRow } from "@/lib/diff-rows";
import { Icon } from "@/components/app/icon";
import { Button } from "@/components/ui/button";

/** Above this many lines the text is one plain block: per-line elements would make the page slow. */
const LINE_LIMIT = 3000;

/**
 * Code, output and logs in one place: theme colours, preserved white space, its own scrolling, optional wrap, and Copy
 * of exactly the text that was given (no line numbers, no wrapping). A diff is drawn with a gutter for the line numbers and
 * the sign, apart from the source.
 */
export function CodeViewer({ text, title, label, language = "text", diff = false, wrap: initialWrap = false, numbered = true, notes, onCopy, headed = false }: {
  text: string;
  /** Shown in the bar ("Output · JSON"). */
  title: string;
  /** Accessible name of the scrolling region. */
  label?: string;
  language?: Language;
  diff?: boolean;
  wrap?: boolean;
  numbered?: boolean;
  /** Extra controls at the end of the bar. */
  notes?: React.ReactNode;
  /** Copies something other than the shown text (a folded preview copies its full original). Resolves to success, or to
   *  undefined when the host does the copy and reports the outcome itself. */
  onCopy?: () => Promise<boolean | undefined>;
  /** The bar's title is the heading of the block. */
  headed?: boolean;
}) {
  const [wrap, setWrap] = React.useState(initialWrap);
  const [copied, setCopied] = React.useState<"ok" | "failed" | undefined>(undefined);
  const tooBig = React.useMemo(() => {
    let count = 1;
    for (let i = text.indexOf("\n"); i !== -1 && count <= LINE_LIMIT; i = text.indexOf("\n", i + 1)) count += 1;
    return count > LINE_LIMIT || text.length > HIGHLIGHT_LIMIT;
  }, [text]);
  const rows = React.useMemo(() => (tooBig || diff ? undefined : lines(tokenize(text, language))), [text, language, diff, tooBig]);
  const changes = React.useMemo(() => (diff && !tooBig ? diffRows(text) : undefined), [text, diff, tooBig]);
  // One file is named by its path; more than one keeps the title it was given.
  const shown = changes?.files.length === 1 ? changes.files[0]! : title;
  const Title = headed ? "h2" : "span";
  React.useEffect(() => {
    if (copied === undefined) return;
    const timer = setTimeout(() => setCopied(undefined), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <div className="cm-code" data-wrap={wrap ? "true" : undefined}>
      <div className="cm-code-bar">
        <Icon name="code" />
        <Title className="cm-code-title" title={shown}>{shown}</Title>
        {changes !== undefined && changes.added + changes.removed > 0 && (
          <span className="cm-code-stats"><span>+{changes.added}</span><span>−{changes.removed}</span></span>
        )}
        <span className="cm-code-tools">
          <span role="status" className="cm-code-copied">{copied === "ok" ? t("web.code.copied") : copied === "failed" ? t("web.legacy.control_center.could_not_copy_select_the_text") : ""}</span>
          <Button type="button" variant="ghost" size="icon-sm" data-key="code:wrap" aria-pressed={wrap} aria-label={t("web.code.wrap")} title={t("web.code.wrap")} onClick={() => setWrap(!wrap)}>
            <Icon name="wrap" />
          </Button>
          {/* A heading block names its buttons; elsewhere the bar stays compact. */}
          <Button type="button" variant="ghost" size={headed ? "sm" : "icon-sm"} data-key="code:copy" aria-label={t("web.code.copy")} title={t("web.code.copy")} onClick={() => { void (onCopy ? onCopy() : copyText(text)).then((ok) => setCopied(ok === undefined ? undefined : ok ? "ok" : "failed")); }}>
            <Icon name="copy" />
            {headed && <span>{t("web.code.copy")}</span>}
          </Button>
          {notes}
        </span>
      </div>
      <pre role="region" tabIndex={0} aria-label={label ?? title} className="cm-code-body">
        {changes !== undefined ? <DiffLines rows={changes.rows} /> : rows === undefined ? text : (
          <code className={cn("cm-code-lines", numbered && "cm-code-numbered")}>
            {rows.map((row, i) => (
              <React.Fragment key={i}>
                <span className="cm-code-line">
                  {row.map((r, j) => (r.c ? <span key={j} className={`cm-tok-${r.c}`}>{r.s}</span> : r.s))}
                </span>
                {i < rows.length - 1 ? "\n" : ""}
              </React.Fragment>
            ))}
          </code>
        )}
      </pre>
    </div>
  );
}

const DIFF_CLASS: Partial<Record<DiffRow["kind"], string>> = { add: "cm-code-added", del: "cm-code-removed", meta: "cm-diff-meta", hunk: "cm-diff-meta" };

function DiffLines({ rows }: { rows: readonly DiffRow[] }) {
  const digits = React.useMemo(() => rows.reduce((n, r) => Math.max(n, String(r.old ?? 0).length, String(r.new ?? 0).length), 2), [rows]);
  return (
    <code className="cm-code-lines" style={{ "--cm-diff-digits": `${digits}ch` } as React.CSSProperties}>
      {rows.map((r, i) => (
        <span key={i} className={cn("cm-code-line cm-diff-line", DIFF_CLASS[r.kind])}>
          {r.kind !== "meta" && r.kind !== "hunk" && (
            <>
              <span className="cm-diff-num" data-side="old">{r.old}</span>
              <span className="cm-diff-num" data-side="new">{r.new}</span>
              <span className="cm-diff-sign">{r.sign}</span>
            </>
          )}
          <span className="cm-diff-text">{r.text}</span>
        </span>
      ))}
    </code>
  );
}
