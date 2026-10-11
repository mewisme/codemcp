import { useMemo } from "react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"

import type { NativeOverlaySurface } from "./native-overlay-model"
import { useNativeOverlayFallback, useNativeOverlaySurface } from "./native-overlay-provider"

export interface DesktopNativeConfirmationProps {
  id: string
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: string
  confirmLabel: string
  cancelLabel?: string
  destructive?: boolean
  disabled?: boolean
  onConfirm: () => void
}

/** A presentation-only confirmation: the action stays in the shell and
 * the existing AlertDialog is retained if native overlay is unavailable. */
export function DesktopNativeConfirmation({
  id,
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel = "Cancel",
  destructive = false,
  disabled = false,
  onConfirm,
}: DesktopNativeConfirmationProps) {
  const surface = useMemo<NativeOverlaySurface | null>(
    () =>
      open
        ? {
            id: `confirmation-${id}`,
            kind: "dialog",
            title: title.slice(0, 250),
            description: description.slice(0, 2000),
            dismissible: !disabled,
            options: [
              { id: "cancel", label: cancelLabel },
              {
                id: "confirm",
                label: confirmLabel,
                destructive,
                disabled,
              },
            ],
          }
        : null,
    [id, open, title, description, cancelLabel, confirmLabel, destructive, disabled]
  )
  const nativePresented = useNativeOverlaySurface(surface, (action) => {
    if (action === "confirm" && !disabled) onConfirm()
    if (action === "cancel" || action === "dismiss") onOpenChange(false)
  })
  const fallbackVisible = useNativeOverlayFallback(
    surface?.id ?? null,
    nativePresented
  )
  return (
    <AlertDialog open={open && fallbackVisible} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={disabled}>{cancelLabel}</AlertDialogCancel>
          <AlertDialogAction
            disabled={disabled}
            variant={destructive ? "destructive" : "default"}
            onClick={onConfirm}
          >
            {confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
