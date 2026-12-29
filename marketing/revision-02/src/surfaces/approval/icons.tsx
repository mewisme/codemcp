import type { CSSProperties } from "react";

/** Paths of the product's own icon set (extensions/codemcp/src/components/app/icons.gen.ts). */
const PATHS = {
  check: ["M20 6 9 17l-5-5"],
  clock: ["M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20", "M12 6v6l4 2"],
  code: ["m16 18 6-6-6-6", "m8 6-6 6 6 6"],
  copy: ["M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2", "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"],
  external: ["M15 3h6v6", "M10 14 21 3", "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"],
  lock: ["M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2", "M7 11V7a5 5 0 0 1 10 0v4"],
  wrap: ["m16 16-3 3 3 3", "M3 12h14.5a1 1 0 0 1 0 7H13", "M3 19h6", "M3 5h18"],
} as const;

export function Icon({ name, size = 28, style }: { name: keyof typeof PATHS; size?: number; style?: CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" style={{ flex: "none", ...style }}>
      {PATHS[name].map((d) => <path key={d} d={d} />)}
    </svg>
  );
}

/** CodeMCP Monogram 06: `outline` is the editor tab icon, `regular` the mark in the page header. */
export function Mark({ variant, size }: { variant: "outline" | "regular"; size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" fill="none" stroke={variant === "outline" ? "#5E5B57" : "#C6613F"} strokeWidth={variant === "outline" ? 5.6 : 7} strokeLinecap="round" strokeLinejoin="round" style={{ flex: "none" }}>
      <path d="M24 18 H46 V34 H29 Q20 34 20 43 V57 Q20 66 29 66 H31 Q34 66 36.5 62 L57 32 L69 51 L82 32 L96 56 V82 L79 61 L69 78 L57 61 L44 82 H24 Q4 82 4 62 V38 Q4 18 24 18 Z" />
    </svg>
  );
}
