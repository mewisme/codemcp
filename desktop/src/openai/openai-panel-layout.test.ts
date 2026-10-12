import { describe, expect, it, vi } from "vitest"

import {
  commitOpenAIUserPanelLayout,
  DEFAULT_OPENAI_PANELS,
  MAX_OPENAI_FANOUT_PERCENT,
} from "./openai-panel-layout"

describe("OpenAI Workspace user resize completion", () => {
  it("collapses without overwriting the last expanded panel widths", () => {
    const saveExpanded = vi.fn()
    const setCollapsed = vi.fn()
    commitOpenAIUserPanelLayout(
      { primary: 100, fanout: 0 },
      false,
      saveExpanded,
      setCollapsed
    )
    expect(setCollapsed).toHaveBeenCalledExactlyOnceWith(true)
    expect(saveExpanded).not.toHaveBeenCalled()
  })

  it("expands from the snap zone and persists only the valid constrained layout", () => {
    const saveExpanded = vi.fn()
    const setCollapsed = vi.fn()
    commitOpenAIUserPanelLayout(
      { primary: 80, fanout: 20 },
      true,
      saveExpanded,
      setCollapsed
    )
    expect(setCollapsed).toHaveBeenCalledExactlyOnceWith(false)
    expect(saveExpanded).toHaveBeenCalledExactlyOnceWith({
      primary: 80,
      fanout: 20,
    })
  })

  it("clamps a drag to one third without toggling and never repeats a collapse transition", () => {
    const saveExpanded = vi.fn()
    const setCollapsed = vi.fn()
    commitOpenAIUserPanelLayout(
      { primary: 57, fanout: 43 },
      false,
      saveExpanded,
      setCollapsed
    )
    expect(saveExpanded).toHaveBeenCalledOnce()
    expect(saveExpanded).toHaveBeenCalledWith(DEFAULT_OPENAI_PANELS)
    expect(setCollapsed).not.toHaveBeenCalled()
    commitOpenAIUserPanelLayout(
      { primary: 100, fanout: 0 },
      true,
      saveExpanded,
      setCollapsed
    )
    expect(saveExpanded).toHaveBeenCalledOnce()
    expect(setCollapsed).not.toHaveBeenCalled()
  })

  it("allows smaller fanout widths but never persists more than one third", () => {
    const saveExpanded = vi.fn()
    const setCollapsed = vi.fn()
    commitOpenAIUserPanelLayout(
      { primary: 95, fanout: 5 },
      false,
      saveExpanded,
      setCollapsed
    )
    expect(saveExpanded).toHaveBeenCalledWith({ primary: 80, fanout: 20 })

    commitOpenAIUserPanelLayout(
      { primary: 60, fanout: 40 },
      false,
      saveExpanded,
      setCollapsed
    )
    expect(saveExpanded).toHaveBeenLastCalledWith({
      primary: 100 - MAX_OPENAI_FANOUT_PERCENT,
      fanout: MAX_OPENAI_FANOUT_PERCENT,
    })
    expect(setCollapsed).not.toHaveBeenCalled()
  })
})
