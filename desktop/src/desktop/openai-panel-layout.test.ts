import { describe, expect, it, vi } from "vitest"
import { commitOpenAIUserPanelLayout } from "./openai-panel-layout"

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

  it("saves a normal drag without toggling and never repeats a collapse transition", () => {
    const saveExpanded = vi.fn()
    const setCollapsed = vi.fn()
    commitOpenAIUserPanelLayout(
      { primary: 57, fanout: 43 },
      false,
      saveExpanded,
      setCollapsed
    )
    expect(saveExpanded).toHaveBeenCalledOnce()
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
})
