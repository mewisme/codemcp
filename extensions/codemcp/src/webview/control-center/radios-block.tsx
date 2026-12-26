// A choice list whose mark is the host's: choosing a row only asks, and the mark moves when the host's next snapshot says so.
import type { Block } from "@/ui/presentation/blocks";
import { send } from "@/lib/bridge";
import { cn } from "cn";
import { ToneStatus } from "@/components/app/tone-status";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import "@/theme/auth.css";

export function RadiosBlock({ b }: { b: Extract<Block, { t: "radios" }> }) {
  return (
    <fieldset className="cc-choice-fieldset cc-choice-compact" aria-busy={b.busy === true}>
      <legend className="cc-subsection-title">{b.label}</legend>
      {b.hint !== undefined ? <p className="cc-choice-hint">{b.hint}</p> : null}
      <RadioGroup value={b.items.find((i) => i.checked)?.id ?? ""} disabled={b.busy === true} onValueChange={(v) => send({ type: "action", action: b.action, target: v })} className="cc-choice-list">
        {b.items.map((it) => (
          <div key={it.id} className={cn("cc-choice-option", it.checked && "cc-choice-selected")}>
            <RadioGroupItem value={it.id} id={`radio-${it.id}`} data-key={`radio:${it.id}`} aria-describedby={`radio-${it.id}-text`} className="mt-0.5 shrink-0" />
            <Label htmlFor={`radio-${it.id}`} className="cc-choice-label">
              <span className="font-semibold">{it.label}</span>
              <span id={`radio-${it.id}-text`} className="text-muted-foreground">{it.text}</span>
            </Label>
            {it.status !== undefined ? <span role="status" className="shrink-0 self-center"><ToneStatus tone={it.status.tone}>{it.status.label}</ToneStatus></span> : null}
          </div>
        ))}
      </RadioGroup>
    </fieldset>
  );
}
