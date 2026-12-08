import { invoke } from "@tauri-apps/api/core"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent, { type UserEvent } from "@testing-library/user-event"
import { beforeEach, expect, it, vi } from "vitest"

import { TelegramSetupCard } from "./telegram-setup"
import { parseTelegramUserId } from "./telegram-setup-model"

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))
const invokeMock = vi.mocked(invoke)
const binding = {
  targetId: "target_one",
  generation: 4,
  runId: "run_one",
  connected: true,
}
const secret = "123456:telegram-bot-token-NEVER-RENDER"
const outcome = {
  token: { configured: true, masked: "123456:••••" },
  enabled: true,
  authorized_users: [42],
}

beforeEach(() => {
  invokeMock.mockReset()
})

async function fill(user: UserEvent, id = "42") {
  await user.type(screen.getByLabelText("Bot token"), secret)
  await user.type(screen.getByLabelText("Authorized user ID"), id)
}

it("parses only positive numeric Telegram user IDs", () => {
  expect(parseTelegramUserId(" 42 ")).toBe(42)
  for (const text of ["", "0", "-5", "4.2", "abc", "1e3", "99999999999999999"])
    expect(parseTelegramUserId(text)).toBeNull()
})

it("submits the token through the protected native command only after confirmation and clears it", async () => {
  invokeMock.mockResolvedValue(outcome)
  const user = userEvent.setup()
  render(<TelegramSetupCard binding={binding} />)
  const review = screen.getByRole("button", { name: "Review Telegram setup" })
  expect(review).toBeDisabled()
  await fill(user)
  expect(review).toBeEnabled()
  await user.click(review)
  expect(invokeMock).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "Save Telegram setup" }))

  await screen.findByText(/Token configured \(123456:••••\)/)
  expect(invokeMock).toHaveBeenCalledTimes(1)
  expect(invokeMock).toHaveBeenCalledWith("desktop_telegram_setup", {
    token: secret,
    user_id: 42,
    expected_target_id: "target_one",
    expected_generation: 4,
    expected_run_id: "run_one",
  })
  expect(screen.getByLabelText("Bot token")).toHaveValue("")
  expect(document.body.textContent).not.toContain(secret)
  expect(screen.getByRole("status")).toHaveTextContent("authorized users: 42")
})

it("rejects invalid user IDs and an unconnected runtime before any native call", async () => {
  const user = userEvent.setup()
  const view = render(<TelegramSetupCard binding={binding} />)
  await fill(user, "-3")
  expect(
    screen.getByRole("button", { name: "Review Telegram setup" })
  ).toBeDisabled()
  view.rerender(
    <TelegramSetupCard binding={{ ...binding, connected: false }} />
  )
  expect(screen.getByLabelText("Bot token")).toBeDisabled()
  expect(screen.getByRole("status")).toHaveTextContent(
    "Connect to a Go runtime"
  )
  expect(invokeMock).not.toHaveBeenCalled()
})

it("clears the typed token on cancel and surfaces a Go failure without echoing it", async () => {
  const user = userEvent.setup()
  render(<TelegramSetupCard binding={binding} />)
  await fill(user)
  await user.click(
    screen.getByRole("button", { name: "Review Telegram setup" })
  )
  await user.click(screen.getByRole("button", { name: "Cancel" }))
  expect(screen.getByLabelText("Bot token")).toHaveValue("")
  expect(invokeMock).not.toHaveBeenCalled()

  invokeMock.mockRejectedValue("Go rejected the Telegram setup")
  await fill(user)
  await user.click(
    screen.getByRole("button", { name: "Review Telegram setup" })
  )
  await user.click(screen.getByRole("button", { name: "Save Telegram setup" }))
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Go rejected the Telegram setup"
  )
  expect(screen.getByLabelText("Bot token")).toHaveValue("")
  expect(document.body.textContent).not.toContain(secret)
})

it("discards a late result and wipes the form when the runtime run changes", async () => {
  let finish!: (value: unknown) => void
  invokeMock.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  const user = userEvent.setup()
  const view = render(<TelegramSetupCard binding={binding} />)
  await fill(user)
  await user.click(
    screen.getByRole("button", { name: "Review Telegram setup" })
  )
  await user.click(screen.getByRole("button", { name: "Save Telegram setup" }))
  await waitFor(() => expect(finish).toBeTypeOf("function"))
  view.rerender(
    <TelegramSetupCard binding={{ ...binding, runId: "run_two" }} />
  )
  await act(async () => finish(outcome))
  expect(screen.queryByText(/Token configured/)).not.toBeInTheDocument()
  expect(screen.getByLabelText("Authorized user ID")).toHaveValue("")
})

it("refuses a malformed Go setup result", async () => {
  invokeMock.mockResolvedValue({ token: "raw-token-echo", enabled: true })
  const user = userEvent.setup()
  render(<TelegramSetupCard binding={binding} />)
  await fill(user)
  await user.click(
    screen.getByRole("button", { name: "Review Telegram setup" })
  )
  await user.click(screen.getByRole("button", { name: "Save Telegram setup" }))
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Go returned an invalid Telegram setup result"
  )
})
