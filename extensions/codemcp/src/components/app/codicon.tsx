import { cn } from "cn";

const ICON = /^[a-z0-9-]{1,40}$/;
/** An editor codicon by the name the host chose (validated again here; anything else is a neutral dot). */
export function Codicon({ name, className }: { name: string | undefined; className?: string }) {
  return <span aria-hidden="true" className={cn("codicon", `codicon-${name !== undefined && ICON.test(name) ? name : "circle-small"}`, className)} />;
}
