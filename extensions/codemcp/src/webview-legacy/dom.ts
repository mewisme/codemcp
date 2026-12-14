// Small DOM helpers shared by the Control Center page modules: elements are built with createElement and setAttribute and
// text is always a text node, so nothing the host sends can become markup.
export type Attrs = Record<string, string | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...kids: (Node | string | undefined)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined) el.setAttribute(k, v);
  for (const k of kids) if (k !== undefined) el.append(k);
  return el;
}

const ICON = /^[a-z0-9-]{1,40}$/;
export const icon = (name: string | undefined): HTMLElement => h("span", { class: `codicon codicon-${name !== undefined && ICON.test(name) ? name : "circle-small"}`, "aria-hidden": "true" });
