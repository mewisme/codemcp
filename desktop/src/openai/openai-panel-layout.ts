// The resizable library performs the 0%/20% snap and hysteresis itself.
// Only user-committed layouts may update the persisted Desktop layout state.
export const MAX_OPENAI_FANOUT_PERCENT = 50
export const MIN_OPENAI_PRIMARY_PERCENT = 100 - MAX_OPENAI_FANOUT_PERCENT
const DEFAULT_OPENAI_FANOUT_PERCENT = 100 / 3
export const DEFAULT_OPENAI_PANELS = {
  primary: 100 - DEFAULT_OPENAI_FANOUT_PERCENT,
  fanout: DEFAULT_OPENAI_FANOUT_PERCENT,
}

// Stored layouts and imperative expands must obey the same constraints as
// dragging the divider, including layouts saved before the half-width limit.
export function constrainOpenAIExpandedPanels(layout: Record<string, number>) {
  const fanout = Math.max(
    20,
    Math.min(layout.fanout, MAX_OPENAI_FANOUT_PERCENT)
  )
  return { primary: 100 - fanout, fanout }
}

export function commitOpenAIUserPanelLayout(
  layout: Record<string, number>,
  collapsed: boolean,
  saveExpandedLayout: (layout: Record<string, number>) => void,
  setCollapsed: (collapsed: boolean) => void
) {
  const nowCollapsed = layout.fanout === 0
  if (!nowCollapsed) saveExpandedLayout(constrainOpenAIExpandedPanels(layout))
  if (nowCollapsed !== collapsed) setCollapsed(nowCollapsed)
}
