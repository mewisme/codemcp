import { useEffect, useLayoutEffect, useMemo, useState } from "react"
import { invoke } from "@tauri-apps/api/core"

import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Alert, AlertDescription } from "@/components/ui/alert"
import {
  Dialog, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle,
} from "@/components/ui/dialog"
import {
  Popover, PopoverAnchor, PopoverContent,
  PopoverDescription, PopoverTitle,
} from "@/components/ui/popover"
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Command, CommandEmpty, CommandGroup, CommandInput,
  CommandItem, CommandList,
} from "@/components/ui/command"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type {
  NativeOverlayFrame, NativeOverlaySurface, NativeOverlayAction,
  NativeOverlayRect,
} from "./native-overlay-model"

declare global {
  interface Window {
    __codemcpOverlayReceive?: (frame: NativeOverlayFrame) => void
    __codemcpOverlaySignalReady?: () => void
  }
}

function VirtualAnchor({ anchor }: { anchor: NativeOverlayRect }) {
  // Radix position measurement is evaluated against the overlay's own client
  // viewport, using the shell-provided logical-pixel anchor.
  const virtualRef = useMemo(
    () => ({
      current: {
        getBoundingClientRect: () => ({
          x: anchor.x, y: anchor.y, top: anchor.y, left: anchor.x,
          right: anchor.x + anchor.width, bottom: anchor.y + anchor.height,
          width: anchor.width, height: anchor.height,
          toJSON: () => ({}),
        }),
      },
    }),
    [anchor.x, anchor.y, anchor.width, anchor.height]
  )
  return <PopoverAnchor virtualRef={virtualRef} />
}

function OverlayOptions({
  surface,
  onAction,
}: {
  surface: NativeOverlaySurface
  onAction: (id: string) => void
}) {
  return (
    <div className="flex flex-col gap-1">
      {(surface.options ?? []).map((option) => (
        <Button
          key={option.id}
          type="button"
          size="sm"
          variant={option.destructive ? "destructive" : "ghost"}
          disabled={option.disabled}
          onClick={() => onAction(option.id)}
          className="h-auto min-h-9 justify-start whitespace-normal text-left"
        >
          <span className="min-w-0 flex-1">
            <span className="block">{option.label}</span>
            {option.description && (
              <span className="block text-xs opacity-70">{option.description}</span>
            )}
          </span>
          {option.shortcut && <span className="ml-auto text-xs opacity-60">{option.shortcut}</span>}
        </Button>
      ))}
    </div>
  )
}

function DialogSurface({
  surface,
  onAction,
}: {
  surface: NativeOverlaySurface
  onAction: (id: string) => void
}) {
  const [now, setNow] = useState(() => Date.now())
  const review = surface.review
  const noDeadline = !review?.expiresAt || review.expiresAt.startsWith("0001-01-01")
  const timestamp = Date.parse(review?.expiresAt ?? "")
  const remaining = Number.isFinite(timestamp)
    ? Math.max(0, Math.ceil((timestamp - now) / 1000))
    : 0
  const expired = Boolean(review && !noDeadline && remaining <= 0)
  const countdown = `${String(Math.floor(remaining / 60)).padStart(2, "0")}:${String(remaining % 60).padStart(2, "0")}`
  useEffect(() => {
    if (!review || noDeadline) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [review, noDeadline])
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onAction("dismiss") }}>
      <DialogContent data-native-overlay-hit className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-lg" showCloseButton={surface.dismissible !== false}>
        <DialogHeader>
          <DialogTitle>{surface.title}</DialogTitle>
          {surface.description && <DialogDescription className="whitespace-pre-wrap">{surface.description}</DialogDescription>}
        </DialogHeader>
        {review ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <Badge variant={!noDeadline && remaining <= 10 ? "destructive" : "secondary"}>
                <span role="timer" aria-label="Approval time remaining">
                  {noDeadline ? "No deadline" : expired ? "Expired" : `${countdown} remaining`}
                </span>
              </Badge>
              <span className="min-w-0 truncate text-xs text-muted-foreground">{review.tool}</span>
            </div>
            <Tabs defaultValue="request">
              <TabsList>
                <TabsTrigger value="request">Request</TabsTrigger>
                <TabsTrigger value="context">Context</TabsTrigger>
              </TabsList>
              <TabsContent value="request" className="flex flex-col gap-2 pt-2">
                <p className="text-sm font-medium break-words">{review.tool} · {review.workspace}</p>
                <p className="text-xs text-muted-foreground">
                  Tool arguments can contain credentials. Open the full request in Approvals
                  to review the exact arguments before allowing it.
                </p>
              </TabsContent>
              <TabsContent value="context" className="flex flex-col gap-2 pt-2 text-xs">
                <p className="break-all"><span className="text-muted-foreground">Request: </span>{review.requestId}</p>
                <p className="break-all"><span className="text-muted-foreground">Workspace: </span>{review.workspace}</p>
                <p className="break-all"><span className="text-muted-foreground">Tool: </span>{review.tool}</p>
                {review.source && <p className="break-all"><span className="text-muted-foreground">Source: </span>{review.source}</p>}
                <p className="break-all"><span className="text-muted-foreground">Expires: </span>{noDeadline ? "No deadline" : review.expiresAt}</p>
              </TabsContent>
            </Tabs>
            {review.error && (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{review.error}</AlertDescription>
              </Alert>
            )}
          </div>
        ) : null}
        <DialogFooter className="gap-2">
          {(surface.options ?? []).map((option) => (
            <Button
              key={option.id}
              type="button"
              disabled={option.disabled || (expired && (option.id === "approve" || option.id === "deny"))}
              variant={option.destructive ? "destructive" : option.id === "review" || option.id === "deny" ? "outline" : "default"}
              onClick={() => onAction(option.id)}
            >
              {option.label}
            </Button>
          ))}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function CommandSurface({
  surface,
  onAction,
}: {
  surface: NativeOverlaySurface
  onAction: (id: string) => void
}) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onAction("dismiss") }}>
      <DialogContent data-native-overlay-hit className="overflow-hidden p-0 sm:max-w-md" showCloseButton={false}>
        <DialogHeader className="sr-only">
          <DialogTitle>{surface.title}</DialogTitle>
          <DialogDescription>{surface.description ?? "Select a command"}</DialogDescription>
        </DialogHeader>
        <Command>
          <CommandInput placeholder={surface.title} />
          <CommandList>
            <CommandEmpty>No results found.</CommandEmpty>
            <CommandGroup>
              {(surface.options ?? []).map((option) => (
                <CommandItem
                  key={option.id}
                  disabled={option.disabled}
                  onSelect={() => onAction(option.id)}
                >
                  <span>{option.label}</span>
                  {option.shortcut && <span className="ml-auto text-xs text-muted-foreground">{option.shortcut}</span>}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  )
}

function PopoverSurface({
  surface,
  onAction,
}: {
  surface: NativeOverlaySurface & { anchor: NativeOverlayRect }
  onAction: (id: string) => void
}) {
  return (
    <Popover open onOpenChange={(open) => { if (!open) onAction("dismiss") }} modal={false}>
      <VirtualAnchor anchor={surface.anchor} />
      <PopoverContent data-native-overlay-hit align="start" sideOffset={6}>
        <PopoverTitle>{surface.title}</PopoverTitle>
        {surface.description && <PopoverDescription>{surface.description}</PopoverDescription>}
        <OverlayOptions surface={surface} onAction={onAction} />
      </PopoverContent>
    </Popover>
  )
}

function MenuSurface({
  surface,
  onAction,
}: {
  surface: NativeOverlaySurface & { anchor: NativeOverlayRect }
  onAction: (id: string) => void
}) {
  const { anchor } = surface
  return (
    <DropdownMenu open onOpenChange={(open) => { if (!open) onAction("dismiss") }} modal={false}>
      <DropdownMenuTrigger asChild>
        <span
          aria-hidden="true"
          className="pointer-events-none fixed block"
          style={{ left: anchor.x, top: anchor.y, width: anchor.width, height: anchor.height }}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent data-native-overlay-hit align="start" sideOffset={6} className="min-w-48">
        {(surface.options ?? []).map((option) => (
          <DropdownMenuItem
            key={option.id}
            disabled={option.disabled}
            variant={option.destructive ? "destructive" : "default"}
            onSelect={() => onAction(option.id)}
          >
            {option.label}
            {option.shortcut && <span className="ml-auto text-xs opacity-60">{option.shortcut}</span>}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function NativeOverlayPresentation({
  frame,
  onAction,
}: {
  frame: NativeOverlayFrame
  onAction: (action: NativeOverlayAction) => void
}) {
  const send = (surfaceId: string, actionId: string) => onAction({
    session: frame.session,
    revision: frame.revision,
    surfaceId,
    actionId,
  })

  useLayoutEffect(() => {
    const root = document.documentElement
    root.classList.toggle("dark", frame.theme.scheme === "dark")
    root.classList.toggle("native-overlay-reduced-motion", frame.theme.reducedMotion)
    document.body.toggleAttribute("data-desktop-canvas-shell", frame.theme.mode === "canvas")
    document.body.style.setProperty("--desktop-canvas-surface-opacity", `${100 - frame.theme.surfaceTransparency}%`)
    document.body.style.setProperty("--desktop-canvas-surface-blur", `${frame.theme.surfaceBlur / 100 * 32}px`)
  }, [frame.theme])

  useEffect(() => {
    let pending = 0
    let last = ""
    const refresh = () => {
      window.cancelAnimationFrame(pending)
      pending = window.requestAnimationFrame(() => {
        const scale = window.devicePixelRatio || 1
        const regions = Array.from(document.querySelectorAll<HTMLElement>("[data-native-overlay-hit]"))
          .map((element) => {
            const rect = element.getBoundingClientRect()
            return {
              x: Math.floor(rect.left * scale),
              y: Math.floor(rect.top * scale),
              width: Math.ceil(rect.width * scale),
              height: Math.ceil(rect.height * scale),
            }
          })
          .filter((rect) => rect.width > 0 && rect.height > 0)
        const signature = JSON.stringify(regions)
        if (signature === last) return
        last = signature
        void invoke("desktop_overlay_host_regions", {
          session: frame.session,
          revision: frame.revision,
          regions,
        }).catch(() => {})
      })
    }
    const observer = new MutationObserver(refresh)
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "data-state"] })
    window.addEventListener("resize", refresh)
    refresh()
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", refresh)
      window.cancelAnimationFrame(pending)
    }
  }, [frame.session, frame.revision, frame.surfaces])

  useEffect(() => {
    // Webview.eval acknowledges only queuing JavaScript, not painting a
    // Radix portal. Confirm the actual native dialog has mounted before
    // suppressing the trusted React shell's approval fallback.
    let disposed = false
    let attempt = 0
    let frameId = 0
    const verify = () => {
      if (disposed) return
      const elements = document.querySelectorAll<HTMLElement>("[data-native-overlay-hit]")
      const rendered = elements.length >= frame.surfaces.length &&
        Array.from(elements).every((element) => {
          const bounds = element.getBoundingClientRect()
          return bounds.width > 0 && bounds.height > 0
        })
      if (rendered) {
        void invoke("desktop_overlay_host_rendered", {
          session: frame.session,
          revision: frame.revision,
          surfaceIds: frame.surfaces.map((surface) => surface.id),
        }).catch(() => {
          // JS may commit one frame before Win32 finishes showing the owned
          // popup. Retry the bounded acknowledgment, never declare success
          // based on eval() alone.
          if (!disposed && ++attempt < 60) {
            frameId = window.requestAnimationFrame(verify)
          }
        })
      } else if (++attempt < 60) {
        frameId = window.requestAnimationFrame(verify)
      }
    }
    frameId = window.requestAnimationFrame(verify)
    return () => {
      disposed = true
      window.cancelAnimationFrame(frameId)
    }
  }, [frame.session, frame.revision, frame.surfaces])

  // Dialog/command stacks remain controlled by the shell registry. For menus
  // and popovers, the most recently registered surface is painted last.
  return (
    <>
      {frame.surfaces.map((surface) => {
        const handle = (id: string) => send(surface.id, id)
        switch (surface.kind) {
          case "dialog":
            return <DialogSurface key={surface.id} surface={surface} onAction={handle} />
          case "command":
            return <CommandSurface key={surface.id} surface={surface} onAction={handle} />
          case "popover":
            return surface.anchor
              ? <PopoverSurface key={surface.id} surface={{ ...surface, anchor: surface.anchor }} onAction={handle} />
              : null
          case "menu":
            return surface.anchor
              ? <MenuSurface key={surface.id} surface={{ ...surface, anchor: surface.anchor }} onAction={handle} />
              : null
        }
      })}
    </>
  )
}

export function NativeOverlayRoot() {
  const [frame, setFrame] = useState<NativeOverlayFrame | null>(null)

  useEffect(() => {
    let mounted = true
    window.__codemcpOverlaySignalReady = () => {
      if (mounted) void invoke("desktop_overlay_host_ready").catch(() => {})
    }
    window.__codemcpOverlayReceive = (incoming) => {
      if (!mounted) return
      setFrame((previous) =>
        !previous || previous.session !== incoming.session || incoming.revision >= previous.revision
          ? incoming : previous
      )
    }
    window.__codemcpOverlaySignalReady()
    return () => {
      mounted = false
      delete window.__codemcpOverlayReceive
      delete window.__codemcpOverlaySignalReady
    }
  }, [])

  if (!frame || frame.surfaces.length === 0) return null
  return (
    <NativeOverlayPresentation
      frame={frame}
      onAction={(action) => {
        void invoke("desktop_overlay_host_action", { action }).catch(() => {})
      }}
    />
  )
}
