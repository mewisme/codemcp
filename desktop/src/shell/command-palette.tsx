import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@/components/ui/command"

import type { DesktopRoutePath } from "./layout-state"
import { navigation } from "./navigation-model"

export function DesktopCommandPalette({
  open,
  currentPath,
  onOpenChange,
  onNavigate,
}: {
  open: boolean
  currentPath: string
  onOpenChange: (open: boolean) => void
  onNavigate: (path: DesktopRoutePath) => void
}) {
  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Navigate CodeMCP Desktop"
      description="Open a Desktop control-center area."
    >
      <Command>
        <CommandInput placeholder="Search Desktop areas..." />
        <CommandList>
          <CommandEmpty>No matching area.</CommandEmpty>
          <CommandGroup heading="Navigate">
            {navigation.map((item) => (
              <CommandItem
                key={item.path}
                data-checked={currentPath === item.path}
                onSelect={() => onNavigate(item.path)}
              >
                <item.icon />
                <span>{item.label}</span>
                {item.shortcut ? (
                  <CommandShortcut>{item.shortcut}</CommandShortcut>
                ) : null}
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
      </Command>
    </CommandDialog>
  )
}
