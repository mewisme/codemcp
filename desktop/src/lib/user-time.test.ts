import { describe, expect, it } from "vitest"

import { formatUserTime } from "./user-time"

const instant = "2026-10-14T08:30:12Z"

describe("formatUserTime", () => {
  it("uses the viewer's timezone and locale for multiple display variants", () => {
    const utc = formatUserTime(instant, {
      variant: "timeWithSeconds",
      locale: "en-GB",
      timeZone: "UTC",
    })
    const bangkok = formatUserTime(instant, {
      variant: "timeWithSeconds",
      locale: "en-GB",
      timeZone: "Asia/Bangkok",
    })
    expect(utc).toBe("08:30:12")
    expect(bangkok).toBe("15:30:12")
    expect(
      formatUserTime(instant, {
        variant: "date",
        locale: "en-GB",
        timeZone: "Asia/Bangkok",
      })
    ).toContain("14 Oct 2026")
    expect(
      formatUserTime(instant, {
        variant: "full",
        locale: "en-GB",
        timeZone: "Asia/Bangkok",
      })
    ).toContain("15:30:12")
    expect(
      formatUserTime("2026-10-14T23:30:12Z", {
        variant: "date",
        locale: "en-GB",
        timeZone: "Asia/Bangkok",
      })
    ).toContain("15 Oct 2026")
  })

  it("follows the browser defaults when no locale or timezone is provided", () => {
    const expected = new Intl.DateTimeFormat(undefined, {
      timeStyle: "medium",
    }).format(new Date(instant))
    expect(formatUserTime(instant, { variant: "timeWithSeconds" })).toBe(
      expected
    )
  })

  it("respects daylight-saving changes for named timezones", () => {
    const options = {
      variant: "timeWithSeconds" as const,
      locale: "en-GB",
      timeZone: "America/New_York",
    }
    expect(formatUserTime("2026-01-14T12:00:00Z", options)).toBe("07:00:00")
    expect(formatUserTime("2026-07-14T12:00:00Z", options)).toBe("08:00:00")
  })

  it("formats relative past and future instants without changing the instant", () => {
    const now = Date.parse(instant)
    expect(
      formatUserTime(now - 120000, {
        variant: "relative",
        locale: "en",
        now,
      })
    ).toContain("2m ago")
    expect(
      formatUserTime(now + 3600000, {
        variant: "relative",
        locale: "en",
        now,
      })
    ).toContain("in 1h")
  })

  it("falls back safely for missing or invalid values", () => {
    expect(formatUserTime(undefined)).toBe("—")
    expect(formatUserTime("bad-timestamp")).toBe("bad-timestamp")
    expect(formatUserTime("bad-timestamp", { fallback: "-" })).toBe(
      "bad-timestamp"
    )
    expect(formatUserTime(Number.NaN, { fallback: "-" })).toBe("-")
    expect(formatUserTime("2026-10-14T08:30:12")).toBe("2026-10-14T08:30:12")
    expect(
      formatUserTime("2026-10-14", {
        variant: "date",
        timeZone: "America/Los_Angeles",
      })
    ).toBe("2026-10-14")
  })
})
