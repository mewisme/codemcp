import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { StatusBadge } from "./status-badge"
import {
  type StatusBadgeTone,
  statusToneClasses,
  statusToneColorClasses,
} from "./status-badge-tone"

const tones: StatusBadgeTone[] = [
  "success",
  "error",
  "warn",
  "info",
  "debug",
  "active",
  "neutral",
]

describe("status tone palette", () => {
  it.each(tones)(
    "exports independent text, background and border classes for %s",
    (tone) => {
      const { text, background, border } = statusToneColorClasses[tone]
      expect(text).toMatch(/(^| )text-/)
      expect(background).toMatch(/^bg-/)
      expect(border).toMatch(/^border-/)
      expect(statusToneClasses[tone]).toBe(`${border} ${background} ${text}`)

      render(<StatusBadge tone={tone}>Example</StatusBadge>)
      const badge = screen.getByText("Example")
      expect(badge).toHaveAttribute("data-status-tone", tone)
      expect(badge).toHaveClass(...[border, background, ...text.split(" ")])
    }
  )
})
