import { invoke, isTauri } from "@tauri-apps/api/core"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { Copy, Minus, Square, X } from "lucide-react"
import { type MouseEvent, useCallback, useEffect, useState } from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { cn } from "@/lib/utils"

import { DesktopAppIcon } from "./app-icon"

type HostPlatform = "macos" | "windows" | "linux" | "other"
type WindowAction = "close" | "minimize" | "maximize"
type ResizeDirection = Parameters<
  ReturnType<typeof getCurrentWindow>["startResizeDragging"]
>[0]

const resizeEdges: Array<{ direction: ResizeDirection; className: string }> = [
  { direction: "North", className: "top-0 right-3 left-3 h-1 cursor-n-resize" },
  {
    direction: "South",
    className: "right-3 bottom-0 left-3 h-1 cursor-s-resize",
  },
  { direction: "West", className: "top-3 bottom-3 left-0 w-1 cursor-w-resize" },
  {
    direction: "East",
    className: "top-3 right-0 bottom-3 w-1 cursor-e-resize",
  },
  { direction: "NorthWest", className: "top-0 left-0 size-3 cursor-nw-resize" },
  {
    direction: "NorthEast",
    className: "top-0 right-0 size-3 cursor-ne-resize",
  },
  {
    direction: "SouthWest",
    className: "bottom-0 left-0 size-3 cursor-sw-resize",
  },
  {
    direction: "SouthEast",
    className: "right-0 bottom-0 size-3 cursor-se-resize",
  },
]

export function DesktopTitlebar({
  onOpenCommand,
}: {
  onOpenCommand?: () => void
}) {
  const native = isTauri()
  const [platform, setPlatform] = useState<HostPlatform | null>(null)
  const [focused, setFocused] = useState(true)
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    if (!native) return
    let active = true
    void invoke<HostPlatform>("desktop_host_platform")
      .then((result) => {
        if (active) setPlatform(result)
      })
      .catch(() => {
        if (active) setPlatform("other")
      })
    return () => {
      active = false
    }
  }, [native])

  useEffect(() => {
    if (!native) return
    const appWindow = getCurrentWindow()
    let active = true
    const listeners: Array<() => void> = []
    const syncMaximized = async () => {
      try {
        const result = await appWindow.isMaximized()
        if (active) setMaximized(result)
      } catch {
        /* The native window may already be closed. */
      }
    }
    void syncMaximized()
    void appWindow
      .isFocused()
      .then((result) => {
        if (active) setFocused(result)
      })
      .catch(() => {})
    void appWindow
      .onFocusChanged(({ payload }) => {
        if (active) setFocused(payload)
      })
      .then((dispose) => {
        if (active) listeners.push(dispose)
        else dispose()
      })
      .catch(() => {})
    void appWindow
      .onResized(() => {
        void syncMaximized()
      })
      .then((dispose) => {
        if (active) listeners.push(dispose)
        else dispose()
      })
      .catch(() => {})
    return () => {
      active = false
      listeners.forEach((dispose) => dispose())
    }
  }, [native])

  const runAction = useCallback(
    async (action: WindowAction) => {
      if (!native) return
      const appWindow = getCurrentWindow()
      try {
        if (action === "close") await appWindow.close()
        else if (action === "minimize") await appWindow.minimize()
        else {
          await appWindow.toggleMaximize()
          setMaximized(await appWindow.isMaximized())
        }
      } catch (error) {
        toast.error(`Unable to ${action} the window`, {
          description: error instanceof Error ? error.message : String(error),
        })
      }
    },
    [native]
  )

  const drag = (event: MouseEvent<HTMLDivElement>) => {
    if (!native || event.button !== 0) return
    if (event.detail === 2) {
      void runAction("maximize")
      return
    }
    void getCurrentWindow()
      .startDragging()
      .catch(() => {})
  }

  const resize = (direction: ResizeDirection, event: MouseEvent) => {
    if (!native || event.button !== 0) return
    void getCurrentWindow()
      .startResizeDragging(direction)
      .catch(() => {})
  }

  const macos = platform === "macos"
  return (
    <>
      <div
        data-desktop-titlebar
        data-titlebar-platform={macos ? "macos" : "windows"}
        data-window-focused={focused}
        className="relative z-30 flex h-9 shrink-0 items-center border-b border-border/70 bg-background/95 text-foreground select-none"
      >
        {macos ? (
          <div
            className="absolute left-3 z-10 flex items-center gap-2"
            role="group"
            aria-label="Window controls"
          >
            <MacButton
              action="close"
              focused={focused}
              disabled={!native}
              onClick={() => void runAction("close")}
            />
            <MacButton
              action="minimize"
              focused={focused}
              disabled={!native}
              onClick={() => void runAction("minimize")}
            />
            <MacButton
              action="maximize"
              focused={focused}
              disabled={!native}
              maximized={maximized}
              onClick={() => void runAction("maximize")}
            />
          </div>
        ) : null}
        <div
          data-desktop-titlebar-drag-region
          onMouseDown={drag}
          aria-label="Drag CodeMCP window"
          className="flex h-full min-w-0 flex-1 cursor-default items-center justify-center px-36 text-[13px] font-medium text-foreground/70"
        >
          {!onOpenCommand ? (
            <div className="pointer-events-none flex min-w-0 items-center gap-2">
              <DesktopAppIcon className="size-4 shrink-0 object-contain" />
              <span className="truncate">CodeMCP Desktop</span>
            </div>
          ) : null}
        </div>
        {onOpenCommand ? (
          <div className="pointer-events-none absolute inset-y-0 right-36 left-36 z-10 flex items-center justify-center">
            <Button
              variant="ghost"
              size="sm"
              aria-label="Jump to"
              onClick={onOpenCommand}
              className="pointer-events-auto h-7 max-w-full gap-2 px-2 text-foreground/70 hover:text-foreground"
            >
              <DesktopAppIcon className="pointer-events-none size-4 shrink-0 object-contain" />
              <span className="truncate">CodeMCP Desktop</span>
              <Kbd>Ctrl K</Kbd>
            </Button>
          </div>
        ) : null}
        {!macos ? (
          <div
            className="absolute inset-y-0 right-0 z-10 flex"
            role="group"
            aria-label="Window controls"
          >
            <WindowsButton
              action="minimize"
              focused={focused}
              disabled={!native}
              onClick={() => void runAction("minimize")}
            />
            <WindowsButton
              action="maximize"
              focused={focused}
              maximized={maximized}
              disabled={!native}
              onClick={() => void runAction("maximize")}
            />
            <WindowsButton
              action="close"
              focused={focused}
              disabled={!native}
              onClick={() => void runAction("close")}
            />
          </div>
        ) : null}
      </div>
      {native && !maximized ? (
        <div
          data-desktop-resize-handles
          className="pointer-events-none absolute inset-0 z-50"
        >
          {resizeEdges.map(({ direction, className }) => (
            <div
              key={direction}
              data-resize-direction={direction}
              onMouseDown={(event) => resize(direction, event)}
              className={cn("pointer-events-auto absolute", className)}
            />
          ))}
        </div>
      ) : null}
    </>
  )
}

function MacButton({
  action,
  focused,
  maximized,
  disabled,
  onClick,
}: {
  action: WindowAction
  focused: boolean
  maximized?: boolean
  disabled: boolean
  onClick: () => void
}) {
  const Icon = action === "close" ? X : action === "minimize" ? Minus : Square
  const label =
    action === "maximize" && maximized
      ? "Restore window"
      : `${action[0].toUpperCase()}${action.slice(1)} window`
  return (
    <button
      type="button"
      data-window-action={action}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "group/mac flex size-3 items-center justify-center rounded-full border border-black/5 transition-[filter,opacity] hover:brightness-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        !focused
          ? "bg-primary/30"
          : action === "close"
            ? "bg-[#ff5f57]"
            : action === "minimize"
              ? "bg-[#ffbd2e]"
              : "bg-[#28c840]"
      )}
    >
      <Icon
        className="size-2 text-black/70 opacity-0 transition-opacity group-hover/mac:opacity-100 group-focus-visible/mac:opacity-100"
        strokeWidth={2.5}
      />
    </button>
  )
}

function WindowsButton({
  action,
  focused,
  maximized,
  disabled,
  onClick,
}: {
  action: WindowAction
  focused: boolean
  maximized?: boolean
  disabled: boolean
  onClick: () => void
}) {
  const Icon =
    action === "close"
      ? X
      : action === "minimize"
        ? Minus
        : maximized
          ? Copy
          : Square
  const label =
    action === "maximize" && maximized
      ? "Restore window"
      : `${action[0].toUpperCase()}${action.slice(1)} window`
  return (
    <button
      type="button"
      data-window-action={action}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex h-full w-11 cursor-pointer items-center justify-center text-foreground transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        action === "close"
          ? "hover:bg-[#e81123] hover:text-white active:bg-[#c50f1f]"
          : "hover:bg-accent",
        !focused && "opacity-50"
      )}
    >
      <Icon
        className={action === "maximize" ? "size-3 scale-x-[-1]" : "size-4"}
        strokeWidth={1.75}
      />
    </button>
  )
}
