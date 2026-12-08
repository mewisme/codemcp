import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { statusToneColorClasses } from "@/components/display/status-badge-tone"
import { TooltipProvider } from "@/components/ui/tooltip"

import { DesktopTunnelReconnectControl } from "./tunnel-reconnect-control"
import type { TunnelReconnectModel } from "./use-tunnel-reconnect"

function model(
  overrides: Partial<TunnelReconnectModel> = {}
): TunnelReconnectModel {
  return {
    status: {
      runtime_running: true,
      tunnel_enabled: true,
      tunnel_configured: true,
      tunnel_running: true,
      tunnel_ready: false,
      tunnel_poll_last_success: "2026-10-16T00:00:00Z",
      tunnel_poll_failures: 2,
      tunnel_poll_error_code: "tunnel_client_not_seen",
      tunnel_poll_http_status: 404,
      tunnel_poll_request_id: "req_test",
    } as NonNullable<TunnelReconnectModel["status"]>,
    stage: null,
    events: [],
    error: "",
    available: true,
    busy: false,
    reconnect: vi.fn(async () => {}),
    ...overrides,
  }
}

describe("DesktopTunnelReconnectControl", () => {
  it.each([false, true])(
    "renders the lifecycle in the %s compact layout",
    (compact) => {
      const reconnect = vi.fn(async () => {})
      const view = model({
        busy: true,
        stage: "verifying",
        reconnect,
        events: [
          {
            stage: "requesting",
            at: "2026-10-16T00:00:00Z",
            message: "Requested",
          },
          {
            stage: "restarting",
            at: "2026-10-16T00:00:01Z",
            message: "Restarted",
          },
          {
            stage: "verifying",
            at: "2026-10-16T00:00:02Z",
            message: "Waiting for poll",
          },
        ],
      })
      render(
        <TooltipProvider>
          <DesktopTunnelReconnectControl
            model={view}
            open
            onOpenChange={() => {}}
            compact={compact}
          />
        </TooltipProvider>
      )
      expect(
        screen.getByLabelText("Tunnel reconnect lifecycle")
      ).toHaveTextContent("Requesting")
      expect(
        screen.getByLabelText("Tunnel reconnect lifecycle")
      ).toHaveTextContent("Restarting")
      expect(
        screen.getByLabelText("Tunnel reconnect lifecycle")
      ).toHaveTextContent("Verifying connection")
      expect(
        screen.getByRole("button", { name: /Reconnecting OpenAI Tunnel/i })
      ).toBeDisabled()
      const trigger = screen.getByRole("button", { name: /OpenAI Tunnel:/ })
      expect(trigger).toHaveAttribute("data-size", compact ? "icon-sm" : "sm")
      expect(trigger).toHaveAttribute("data-status-tone", "active")
      expect(trigger).toHaveClass(
        ...statusToneColorClasses.active.text.split(" ")
      )
      expect(trigger.querySelector("[data-slot='badge']")).toBeNull()
      if (compact) {
        expect(trigger).toHaveClass("[&_svg]:size-3.5!")
      }
      expect(screen.getByText(/last successful poll/i)).toBeInTheDocument()
      expect(screen.getByText("tunnel_client_not_seen")).toBeInTheDocument()
      expect(screen.getByText("req_test")).toBeInTheDocument()
    }
  )

  it("requires confirmation before an explicit retry and shows the error", async () => {
    const reconnect = vi.fn(async (confirmed: boolean) => {
      void confirmed
    })
    render(
      <TooltipProvider>
        <DesktopTunnelReconnectControl
          model={model({
            stage: "failed",
            error: "OpenAI unavailable",
            reconnect,
          })}
          open
          onOpenChange={() => {}}
        />
      </TooltipProvider>
    )
    expect(screen.getByRole("alert")).toHaveTextContent("OpenAI unavailable")
    fireEvent.click(
      screen.getByRole("button", { name: "Reconnect OpenAI Tunnel" })
    )
    expect(reconnect).not.toHaveBeenCalled()
    expect(
      await screen.findByText(/OpenAI tunnel connection will be dropped/i)
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(reconnect).not.toHaveBeenCalled()
    fireEvent.click(
      screen.getByRole("button", { name: "Reconnect OpenAI Tunnel" })
    )
    fireEvent.click(
      await screen.findByRole("button", { name: "Reconnect tunnel" })
    )
    expect(reconnect).toHaveBeenCalledExactlyOnceWith(true)
  })

  it("disables reconnection without a configured tunnel or runtime binding", () => {
    const view = model({ available: false })
    render(
      <TooltipProvider>
        <DesktopTunnelReconnectControl
          model={view}
          open
          onOpenChange={() => {}}
        />
      </TooltipProvider>
    )
    expect(
      screen.getByRole("button", { name: "Reconnect OpenAI Tunnel" })
    ).toBeDisabled()
  })
})
