// An accessible compact alternative to a tall select for two or three related choices.
import type { ResolvedField } from "../src/ui/forms/types.js";
import { h } from "./dom.js";

export function choiceControl(
  formId: string, f: ResolvedField, id: string, selected: string, disabled: boolean,
  desc: string | undefined, change: (value: string) => void,
): HTMLElement {
  const group = h("div", { id, class: "choice-group", role: "radiogroup", "aria-labelledby": `${id}-label`, "aria-describedby": desc });
  for (const [i, option] of (f.options ?? []).entries()) {
    const inputId = `${id}-choice-${i}`;
    const input = h("input", {
      type: "radio", id: inputId, name: id,
      "data-key": `field:${formId}:${f.id}:${option.value}`,
      ...(disabled ? { disabled: "" } : {}),
    });
    input.checked = selected === option.value;
    input.addEventListener("change", () => { if (input.checked) change(option.value); });
    group.append(h("label", { class: "choice", for: inputId }, input, h("span", {}, option.label)));
  }
  return group;
}