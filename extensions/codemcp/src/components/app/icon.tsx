import * as React from "react";
import { cn } from "cn";
import { ICONS } from "@/components/app/icons.gen";

/** An icon by the semantic name the host chose; anything unknown is a neutral dot. `name~spin` turns it. */
export function Icon({ name, className }: { name: string | undefined; className?: string }) {
  const spin = name?.endsWith("~spin") === true;
  const key = spin ? name.slice(0, -5) : name;
  const known = key !== undefined && Object.prototype.hasOwnProperty.call(ICONS, key) ? key : "circle-small";
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      data-icon={known}
      className={cn("cm-icon", spin && "cm-spin", className)}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {ICONS[known]!.map(([tag, attrs], i) => React.createElement(tag, { key: i, ...attrs }))}
    </svg>
  );
}
