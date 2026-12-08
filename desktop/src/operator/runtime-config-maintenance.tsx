import { KeyRound, Trash2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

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
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  DELETE_CONFIGURATION_CONFIRMATION,
  initializeRuntimeConfig,
  MCP_TOKEN_REVEAL_COMMAND,
  REINITIALIZE_CONFIRMATION,
  resetRuntimeConfig,
} from "@/native/protected"
import { readRuntimeTargets, type RuntimeTargetView } from "@/native/runtime"

type Maintenance = "initialize" | "reinitialize" | "reset"

const errorText = (value: unknown) =>
  value instanceof Error ? value.message : String(value)

function describeInitialization(receipt: {
  token_delivered: boolean
  delivery_error?: string
}) {
  if (receipt.token_delivered)
    return "Configuration initialized. The new MCP token was copied to the system clipboard."
  return (
    "Configuration initialized, but the MCP token was not copied" +
    (receipt.delivery_error === "stale_session"
      ? " because the Desktop session changed."
      : " because the system clipboard was unavailable.") +
    ` Run \`${MCP_TOKEN_REVEAL_COMMAND}\` in a separate terminal.`
  )
}

/**
 * Native-owned configuration lifecycle for the exact inspected target:
 * initialize, reinitialize (rotates the MCP token) and reset. The Go runtime
 * performs and verifies every change; nothing here sees a credential.
 */
export function RuntimeConfigMaintenance({
  target,
  busy,
  runId,
  onRefresh,
}: {
  target: RuntimeTargetView | null
  busy: boolean
  runId?: string
  onRefresh: () => Promise<unknown> | void
}) {
  const [pending, setPending] = useState<Maintenance | null>(null)
  const [typed, setTyped] = useState("")
  const [working, setWorking] = useState(false)

  const unavailable = !target
    ? "Select a runtime target first."
    : !target.binary_installed
      ? "A verified CodeMCP executable is required (prerequisite). Install it first; Desktop does not provision it."
      : target.ownership_conflict
        ? "Runtime ownership conflict: configuration changes are disabled."
        : ""
  const disabled = Boolean(unavailable) || busy || working
  const literal =
    pending === "reset"
      ? DELETE_CONFIGURATION_CONFIRMATION
      : pending === "reinitialize"
        ? REINITIALIZE_CONFIRMATION
        : ""

  async function run() {
    const kind = pending
    setPending(null)
    setTyped("")
    if (!target || !kind || disabled) return
    setWorking(true)
    try {
      // Recheck native authority at execution time: exact target, state and run.
      const snapshot = await readRuntimeTargets()
      const inspected = snapshot.targets.find(
        (item) => item.target_id === target.target_id
      )
      if (
        !inspected ||
        inspected.state !== target.state ||
        inspected.configured !== target.configured ||
        !inspected.binary_installed
      )
        throw new Error("Runtime target changed or has no verified executable.")
      const binding = {
        targetId: target.target_id,
        generation: snapshot.switch_generation,
        state: target.state,
        runId: target.running ? runId : undefined,
      }
      if (kind === "reset") {
        await resetRuntimeConfig(binding, typed)
        toast.success("Configuration deleted for this runtime target.")
      } else {
        const receipt = await initializeRuntimeConfig(binding, {
          force: kind === "reinitialize",
          confirmation: kind === "reinitialize" ? typed : undefined,
        })
        toast.success(describeInitialization(receipt))
      }
      await onRefresh()
    } catch (value) {
      toast.error("Configuration change failed", {
        description: errorText(value),
      })
    } finally {
      setWorking(false)
    }
  }

  return (
    <section
      aria-label="Runtime configuration maintenance"
      className="flex flex-col gap-2"
    >
      <div className="space-y-0.5">
        <h3 className="text-sm font-medium">Configuration</h3>
        <p className="text-xs text-muted-foreground">
          {unavailable ||
            (target?.configured
              ? "Reinitializing keeps your settings and rotates the MCP token. Resetting deletes configuration, state, secrets and owned browser profiles; project folders are never touched."
              : "This runtime target has no configuration yet.")}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {!target?.configured && (
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => setPending("initialize")}
          >
            <KeyRound data-icon="inline-start" /> Initialize configuration
          </Button>
        )}
        {target?.configured && (
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => setPending("reinitialize")}
            >
              <KeyRound data-icon="inline-start" /> Reinitialize and rotate
              token
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={disabled}
              onClick={() => setPending("reset")}
            >
              <Trash2 data-icon="inline-start" /> Reset configuration
            </Button>
          </>
        )}
      </div>
      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPending(null)
            setTyped("")
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pending === "reset"
                ? "Delete this runtime's configuration?"
                : pending === "reinitialize"
                  ? "Reinitialize configuration?"
                  : "Initialize configuration?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pending === "reset"
                ? "This removes configuration, state, secrets and owned browser profiles for the selected target. A running runtime is stopped first. Projects and the CodeMCP executable are kept. This cannot be undone."
                : pending === "reinitialize"
                  ? "Settings are kept, but the MCP token is rotated: connected MCP clients stop working until they use the new token. A running runtime is stopped first. The new token is copied to the system clipboard, which other applications can read."
                  : "Creates the default configuration and a new MCP token, copied to the system clipboard (readable by other applications)."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {literal && (
            <label className="flex flex-col gap-1 text-xs">
              Type <code>{literal}</code> to confirm
              <Input
                aria-label="Confirmation phrase"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                autoComplete="off"
              />
            </label>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant={pending === "reset" ? "destructive" : "default"}
              disabled={Boolean(literal) && typed !== literal}
              onClick={() => void run()}
            >
              {pending === "reset"
                ? "Delete configuration"
                : pending === "reinitialize"
                  ? "Reinitialize"
                  : "Initialize"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
