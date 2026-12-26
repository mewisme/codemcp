// Text safety shared by every page shell: what the user reads is made visible, what goes into markup is escaped.
/** Control and bidirectional-override characters could hide or reorder text in what the user reads; they are shown as escapes. */
export function visible(s: string): string {
  // The set the gateway refuses in a launched value (`printable` in capabilities/mod.rs), but tabs and line ends stay.
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|\r(?!\n)/g, (c) => `⟦U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}⟧`);
}

export const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
