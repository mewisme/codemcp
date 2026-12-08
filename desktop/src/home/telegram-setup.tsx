import { Send } from "lucide-react"
import { useEffect, useRef, useState } from "react"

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
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"

import {
  parseTelegramUserId,
  setupTelegram,
  telegramBindingReady,
  type TelegramSetupBinding,
  type TelegramSetupResult,
  validateTelegramToken,
} from "./telegram-setup-model"

/**
 * Scoped Telegram setup on the Connections surface. The bot token lives only
 * in this component's transient state: it is cleared after submit, cancel and
 * any target/run/generation change and never reaches a store or log.
 */
export function TelegramSetupCard({
  binding,
}: {
  binding: TelegramSetupBinding
}) {
  const [token, setToken] = useState("")
  const [userText, setUserText] = useState("")
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [result, setResult] = useState<TelegramSetupResult | null>(null)
  const epoch = useRef(0)
  const key = [
    binding.targetId,
    binding.runId,
    binding.generation,
    binding.connected,
  ].join(":")
  const ready = telegramBindingReady(binding)
  const userId = parseTelegramUserId(userText)
  const tokenValid = validateTelegramToken(token)
  const reviewBlocked = !ready || busy || !tokenValid || userId === null
  const reviewReason = busy
    ? "Saving Telegram setup…"
    : !ready
      ? "Connect to a Go runtime to configure Telegram."
      : !tokenValid && userId === null
        ? "Enter a valid bot token and a numeric Telegram user ID."
        : !tokenValid
          ? "Enter a valid bot token."
          : userId === null
            ? "Enter a positive numeric Telegram user ID."
            : ""

  useEffect(() => {
    const current = ++epoch.current
    queueMicrotask(() => {
      if (epoch.current !== current) return
      setToken("")
      setUserText("")
      setConfirming(false)
      setBusy(false)
      setError("")
      setResult(null)
    })
    const lifetime = epoch
    return () => {
      lifetime.current++
    }
  }, [key])

  const reset = () => {
    setToken("")
    setUserText("")
    setConfirming(false)
  }

  const submit = async () => {
    const current = epoch.current
    const secret = token
    setConfirming(false)
    if (!ready || userId === null || !tokenValid) return
    // The credential leaves component state before the request is awaited.
    setToken("")
    setBusy(true)
    setError("")
    setResult(null)
    try {
      const outcome = await setupTelegram(binding, secret, userId)
      if (epoch.current !== current) return
      setResult(outcome)
      setUserText("")
    } catch (cause) {
      if (epoch.current === current)
        setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (epoch.current === current) setBusy(false)
    }
  }

  return (
    <Card size="sm" className="w-full">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Send data-icon="inline-start" />
          Telegram setup
        </CardTitle>
        <CardDescription>
          Store the bot token in protected Go storage and authorize one Telegram
          user. Worker readiness is reported above from the runtime status.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 pb-3">
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="telegram-bot-token">Bot token</FieldLabel>
            <Input
              id="telegram-bot-token"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={token}
              disabled={!ready || busy}
              onChange={(event) => setToken(event.target.value)}
            />
            <FieldDescription>
              Entered once and never displayed after saving.
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="telegram-user-id">
              Authorized user ID
            </FieldLabel>
            <Input
              id="telegram-user-id"
              inputMode="numeric"
              autoComplete="off"
              value={userText}
              aria-invalid={userText.trim() !== "" && userId === null}
              disabled={!ready || busy}
              onChange={(event) => setUserText(event.target.value)}
            />
            <FieldDescription>
              A positive numeric Telegram user ID.
            </FieldDescription>
          </Field>
        </FieldGroup>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={reviewBlocked}
            aria-describedby={
              reviewBlocked && reviewReason
                ? "telegram-review-reason"
                : undefined
            }
            onClick={() => setConfirming(true)}
          >
            Review Telegram setup
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={reset}>
            Clear form
          </Button>
        </div>
        {reviewBlocked && reviewReason && (
          <p
            id="telegram-review-reason"
            role={ready ? undefined : "status"}
            className="text-xs text-muted-foreground"
          >
            {reviewReason}
          </p>
        )}
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        {result && (
          <p role="status" className="text-xs text-muted-foreground">
            Token {result.token.configured ? "configured" : "not configured"}
            {result.token.masked ? ` (${result.token.masked})` : ""} · Telegram{" "}
            {result.enabled ? "enabled" : "disabled"} · authorized users:{" "}
            {result.authorized_users.join(", ") || "none"}
            {result.token.runtime_sync_pending
              ? " · runtime reload pending"
              : ""}
          </p>
        )}
      </CardContent>
      <AlertDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!open) reset()
          else setConfirming(true)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Save Telegram bot token?</AlertDialogTitle>
            <AlertDialogDescription>
              The token replaces any stored Telegram credential and user{" "}
              {userId ?? "?"} becomes authorized. If authorization fails Go
              restores the previous credential.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void submit()}>
              Save Telegram setup
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  )
}
