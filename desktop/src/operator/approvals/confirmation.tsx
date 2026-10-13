import { ShieldCheck } from "lucide-react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import type { ApprovalRequest } from "@/lib/api-types"

export type Decision = "approve" | "deny" | "revoke"
export type Confirmation = {
  id: string
  action: Decision
  generation: number
  targetId?: string
  runtimeGeneration?: number
  runId?: string
}

export function ApprovalConfirmation({
  confirmation,
  selectedRequest,
  valid,
  pending,
  reason,
  setReason,
  onCancel,
  onConfirm,
}: {
  confirmation: Confirmation | null
  selectedRequest?: ApprovalRequest
  valid: boolean
  pending: boolean
  reason: string
  setReason: (value: string) => void
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <AlertDialog
      open={confirmation !== null}
      onOpenChange={(open) => {
        if (!open && !pending) onCancel()
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Confirm approval action</AlertDialogTitle>
          <AlertDialogDescription>
            {confirmation
              ? `Confirm ${confirmation.action} for ${confirmation.id}?`
              : ""}
            {selectedRequest ? ` ${selectedRequest.title}` : ""}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {confirmation?.action !== "revoke" ? (
          <Textarea
            aria-label="Decision reason"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="Optional decision reason"
            rows={2}
          />
        ) : null}
        {!valid ? (
          <Alert variant="destructive">
            <ShieldCheck />
            <AlertDescription>
              Runtime target changed; cancel and review again.
            </AlertDescription>
          </Alert>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button
            disabled={!valid || pending}
            variant={
              confirmation?.action === "approve" ? "default" : "destructive"
            }
            onClick={() => onConfirm()}
          >
            Confirm
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
