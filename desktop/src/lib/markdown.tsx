"use client"

import * as React from "react"
import ReactMarkdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import { cn } from "cn"
import { ScrollArea } from "@/components/ui/scroll-area"

// Keep navigation explicit: untrusted Markdown must not execute code or
// auto-load third-party images. No rehype-raw / HTML injection is enabled.
export function safeMarkdownUrl(value: string): string {
  const url = value.trim()
  if (!url || /[\u0000-\u001f\u007f\\]/.test(url) || url.startsWith("//")) {
    return ""
  }
  if (/^(https?:\/\/|mailto:)/i.test(url)) return url
  if (/^[a-z][a-z\d+.-]*:/i.test(url)) return ""
  if (
    url.startsWith("#") ||
    url.startsWith("/") ||
    url.startsWith("./") ||
    url.startsWith("../") ||
    url.startsWith("?") ||
    /^[^:/?#][^:]*$/.test(url)
  ) {
    return url
  }
  return ""
}

const remarkPlugins = [remarkGfm]

const components: Components = {
  h1: ({ children }) => (
    <h1 className="mt-4 mb-2 text-lg font-semibold tracking-tight">
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2 className="mt-4 mb-2 text-base font-semibold tracking-tight">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="mt-3 mb-1.5 text-sm font-semibold">{children}</h3>
  ),
  h4: ({ children }) => (
    <h4 className="mt-3 mb-1 text-sm font-semibold">{children}</h4>
  ),
  h5: ({ children }) => (
    <h5 className="mt-2 mb-1 text-xs font-semibold">{children}</h5>
  ),
  h6: ({ children }) => (
    <h6 className="mt-2 mb-1 text-xs font-semibold">{children}</h6>
  ),
  p: ({ children }) => <p className="my-2 leading-relaxed">{children}</p>,
  strong: ({ children }) => (
    <strong className="font-semibold">{children}</strong>
  ),
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => (
    <del className="text-muted-foreground line-through">{children}</del>
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-3 border-l-2 border-border pl-3 text-muted-foreground italic">
      {children}
    </blockquote>
  ),
  ul: ({ children, className }) => (
    <ul className={cn("my-2 ml-5 list-disc space-y-1", className)}>
      {children}
    </ul>
  ),
  ol: ({ children, start, className }) => (
    <ol
      start={start}
      className={cn("my-2 ml-5 list-decimal space-y-1", className)}
    >
      {children}
    </ol>
  ),
  li: ({ children, className }) => (
    <li className={cn("min-w-0 pl-0.5 [&>p]:my-0", className)}>{children}</li>
  ),
  input: ({ type, checked }) =>
    type === "checkbox" ? (
      <input
        type="checkbox"
        disabled
        readOnly
        checked={Boolean(checked)}
        aria-label={checked ? "Completed task" : "Incomplete task"}
        className="mr-1 size-3.5 align-middle accent-primary"
      />
    ) : null,
  a: ({ children, href, title }) =>
    href ? (
      <a
        href={href}
        title={title}
        target="_blank"
        rel="noopener noreferrer"
        referrerPolicy="no-referrer"
        className="font-medium break-words text-current underline underline-offset-2 focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ alt }) => (
    <span
      className="text-muted-foreground"
      role="img"
      aria-label={alt || "Image"}
    >
      {alt || "Image"}
    </span>
  ),
  pre: ({ children, node }) => {
    const code = node?.children.find(
      (child) => child.type === "element" && child.tagName === "code"
    )
    const classes = code?.type === "element" ? code.properties.className : null
    const language = Array.isArray(classes)
      ? classes
          .find(
            (value) =>
              typeof value === "string" && value.startsWith("language-")
          )
          ?.slice(9)
      : undefined
    return (
      <ScrollArea
        scrollbarOrientation="horizontal"
        className="my-3 max-w-full min-w-0 rounded-md border border-border bg-muted/50"
      >
        <pre
          data-language={language}
          className="w-max min-w-full p-3 pb-4 text-xs leading-relaxed [tab-size:2] text-foreground [&_code]:!bg-transparent [&_code]:!p-0"
        >
          {children}
        </pre>
      </ScrollArea>
    )
  },
  code: ({ children, className }) => (
    <code
      className={cn(
        "rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]",
        className
      )}
    >
      {children}
    </code>
  ),
  table: ({ children }) => (
    <ScrollArea
      scrollbarOrientation="horizontal"
      className="my-3 max-w-full min-w-0 rounded-md border border-border"
      role="region"
      aria-label="Markdown table"
      tabIndex={0}
    >
      <table className="w-full min-w-max border-collapse text-left text-xs">
        {children}
      </table>
    </ScrollArea>
  ),
  thead: ({ children }) => <thead className="bg-muted/60">{children}</thead>,
  tr: ({ children }) => (
    <tr className="border-b border-border last:border-0">{children}</tr>
  ),
  th: ({ children }) => (
    <th
      scope="col"
      className="border-r border-border px-3 py-2 font-semibold last:border-r-0"
    >
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td className="max-w-72 border-r border-border px-3 py-2 align-top break-words last:border-r-0">
      {children}
    </td>
  ),
  hr: () => <hr className="my-4 border-border" />,
}

/** Render GFM without raw HTML, scriptable URLs or automatic image requests. */
export function renderMarkdown(markdown: string): React.ReactNode {
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      components={components}
      urlTransform={safeMarkdownUrl}
      skipHtml
    >
      {markdown}
    </ReactMarkdown>
  )
}

export interface MarkdownProps {
  /** Markdown source may end mid-token while streaming. */
  children: string
  className?: string
}

/** Shared safe Markdown renderer for Response, Message and Agent Inspect. */
export function Markdown({ children, className }: MarkdownProps) {
  return (
    <div
      className={cn(
        "max-w-full min-w-0 text-sm break-words [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
        className
      )}
    >
      {renderMarkdown(children)}
    </div>
  )
}
