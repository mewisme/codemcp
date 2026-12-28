import * as React from "react";
import { cn } from "cn";
import { t } from "@/lib/i18n";
import { copyText } from "@/lib/copy-text";
import { HIGHLIGHT_LIMIT, lines, tokenize, type Language } from "@/lib/highlight";
import { Icon } from "@/components/app/icon";
import { Button } from "@/components/ui/button";

/** Above this many lines the text is one plain block: per-line elements would make the page slow. */
const LINE_LIMIT = 3000;

/**
 * The colour of every line of a unified diff. Inside a hunk the first character decides alone, for as many lines as the hunk says
 * it has: a removed `-- comment` reads `--- comment` and is no file header there.
 */
function diffClasses(rows: readonly string[]): (string | undefined)[] {
  let oldLeft = 0;
  let newLeft = 0;
  return rows.map((l) => {
    const inHunk = oldLeft > 0 || newLeft > 0;
    const hunk = inHunk ? null : /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(l);
    if (hunk) { oldLeft = Number(hunk[1] ?? 1); newLeft = Number(hunk[2] ?? 1); return undefined; }
    const sign = l[0];
    if (inHunk && sign !== "\\") {
      if (sign !== "+") oldLeft--;
      if (sign !== "-") newLeft--;
    }
    if (sign === "+") return inHunk || !l.startsWith("+++") ? "cm-code-added" : undefined;
    if (sign === "-") return inHunk || !l.startsWith("---") ? "cm-code-removed" : undefined;
    return undefined;
  });
}

/**
 * Code, output and logs in one place: theme colours, preserved white space, its own scrolling, optional wrap, and Copy
 * of exactly the text that was given (no line numbers, no wrapping).
 */
export function CodeViewer({ text, title, label, language = "text", diff = false, wrap: initialWrap = false, numbered = true, notes, onCopy }: {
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
}) {
  const [wrap, setWrap] = React.useState(initialWrap);
  const [copied, setCopied] = React.useState<"ok" | "failed" | undefined>(undefined);
  const rows = React.useMemo(() => {
    let count = 1;
    for (let i = text.indexOf("\n"); i !== -1 && count <= LINE_LIMIT; i = text.indexOf("\n", i + 1)) count += 1;
    if (count > LINE_LIMIT || text.length > HIGHLIGHT_LIMIT) return undefined;
    return lines(tokenize(text, diff ? "text" : language));
  }, [text, language, diff]);
  const classes = React.useMemo(() => (diff && rows ? diffClasses(rows.map((row) => row.map((r) => r.s).join(""))) : undefined), [rows, diff]);
  React.useEffect(() => {
    if (copied === undefined) return;
    const timer = setTimeout(() => setCopied(undefined), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <div className="cm-code" data-wrap={wrap ? "true" : undefined}>
      <div className="cm-code-bar">
        <Icon name="code" />
        <span className="cm-code-title">{title}</span>
        <span className="cm-code-tools">
          {notes}
          <span role="status" className="cm-code-copied">{copied === "ok" ? t("web.code.copied") : copied === "failed" ? t("web.legacy.control_center.could_not_copy_select_the_text") : ""}</span>
          <Button type="button" variant="ghost" size="icon-sm" data-key="code:wrap" aria-pressed={wrap} aria-label={t("web.code.wrap")} title={t("web.code.wrap")} onClick={() => setWrap(!wrap)}>
            <Icon name="wrap" />
          </Button>
          <Button type="button" variant="ghost" size="icon-sm" data-key="code:copy" aria-label={t("web.code.copy")} title={t("web.code.copy")} onClick={() => { void (onCopy ? onCopy() : copyText(text)).then((ok) => setCopied(ok === undefined ? undefined : ok ? "ok" : "failed")); }}>
            <Icon name="copy" />
          </Button>
        </span>
      </div>
      <pre role="region" tabIndex={0} aria-label={label ?? title} className="cm-code-body">
        {rows === undefined ? text : (
          <code className={cn("cm-code-lines", numbered && "cm-code-numbered")}>
            {rows.map((row, i) => {
              return (
                <React.Fragment key={i}>
                  <span className={cn("cm-code-line", classes?.[i])}>
                    {row.map((r, j) => (r.c ? <span key={j} className={`cm-tok-${r.c}`}>{r.s}</span> : r.s))}
                  </span>
                  {i < rows.length - 1 ? "\n" : ""}
                </React.Fragment>
              );
            })}
          </code>
        )}
      </pre>
    </div>
  );
}
