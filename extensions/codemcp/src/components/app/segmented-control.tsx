// A single choice drawn as a segmented group while every label fits on one line, and as a dropdown when it does not. The
// fit is measured (long translations, zoom, a narrow column), never guessed from a breakpoint, so nothing scrolls sideways.
// A hidden copy of the labels gives the width the group needs whichever of the two is on screen.
import * as React from "react";
import { cn } from "cn";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toggleVariants } from "@/components/ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

export interface SegmentOption { value: string; label: string; key: string }

export interface SegmentedControlProps {
  options: SegmentOption[];
  /** The chosen option's value, or "" when none is. */
  value: string;
  onChange(value: string): void;
  disabled?: boolean;
  id?: string;
  spacing?: number;
  /** Class of the group, and of each of its items. */
  className: string;
  itemClassName?: string;
  hostClassName?: string;
  /** `data-key` of the dropdown; the group's items carry their option's own. */
  selectKey?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string | undefined;
  "aria-invalid"?: boolean | undefined;
}

export function SegmentedControl({ options, value, onChange, disabled = false, id, spacing = 0, className, itemClassName, hostClassName, selectKey, ...aria }: SegmentedControlProps) {
  const host = React.useRef<HTMLDivElement>(null);
  const ruler = React.useRef<HTMLDivElement>(null);
  const [compact, setCompact] = React.useState(false);
  const [need, setNeed] = React.useState<number>();
  const shape = React.useRef(false);
  const open = React.useRef(false);
  /** The control held focus when the shape changed: the new shape gets it. */
  const refocus = React.useRef(false);

  React.useLayoutEffect(() => {
    const box = host.current;
    const probe = ruler.current;
    if (!box || !probe) return;
    const measure = (): void => {
      const needed = probe.scrollWidth;
      // Nothing is measurable in a hidden tab: keep the shape until there is a width.
      if (needed === 0) return;
      setNeed(needed);
      const available = box.clientWidth;
      if (available === 0) return;
      const next = needed > available;
      if (next === shape.current) return;
      shape.current = next;
      refocus.current = open.current || box.contains(box.ownerDocument.activeElement);
      open.current = false;
      setCompact(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(probe);
    return () => observer.disconnect();
  }, []);

  React.useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    const box = host.current;
    const target = compact
      ? box?.querySelector<HTMLElement>('[data-slot="select-trigger"]')
      : box?.querySelector<HTMLElement>('[data-slot="toggle-group-item"][data-state="on"]') ?? box?.querySelector<HTMLElement>('[data-slot="toggle-group-item"]');
    target?.focus({ preventScroll: true });
  }, [compact]);

  // One pixel of slack: widths are rounded to whole pixels, and a fraction must not turn a fitting group into a dropdown.
  const style = need === undefined ? undefined : { "--segments-need": `${need + 1}px` } as React.CSSProperties;
  return (
    <div ref={host} className={cn("cc-segmented-host", hostClassName)} style={style} data-compact={compact || undefined}>
      <div className="cc-segmented-probe" aria-hidden="true">
        <div ref={ruler} className={cn("cc-segmented-ruler", className)}>
          {options.map((o) => <span key={o.value} data-segmented-measure className={cn(toggleVariants({ variant: "outline", size: "sm" }), itemClassName)}>{o.label}</span>)}
        </div>
      </div>
      {compact ? (
        <Select value={value} disabled={disabled} onValueChange={onChange} onOpenChange={(o) => { open.current = o; }}>
          <SelectTrigger id={id} data-key={selectKey} {...aria}><SelectValue /></SelectTrigger>
          <SelectContent>{options.map((o) => <SelectItem key={o.value} value={o.value} data-key={o.key}>{o.label}</SelectItem>)}</SelectContent>
        </Select>
      ) : (
        <ToggleGroup type="single" variant="outline" size="sm" spacing={spacing} id={id} value={value} disabled={disabled} {...aria} className={className}
          onValueChange={(v) => { if (v !== "" && v !== value) onChange(v); }}>
          {options.map((o) => <ToggleGroupItem key={o.value} value={o.value} data-key={o.key} aria-label={o.label} className={itemClassName}>{o.label}</ToggleGroupItem>)}
        </ToggleGroup>
      )}
    </div>
  );
}
