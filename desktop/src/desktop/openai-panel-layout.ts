// The resizable library performs the 0%/20% snap and hysteresis itself.
// Only user-committed layouts may update the persisted Desktop layout state.
export function commitOpenAIUserPanelLayout(
  layout: Record<string, number>,
  collapsed: boolean,
  saveExpandedLayout: (layout: Record<string, number>) => void,
  setCollapsed: (collapsed: boolean) => void
) {
  const nowCollapsed = layout.fanout === 0
  if (!nowCollapsed) saveExpandedLayout(layout)
  if (nowCollapsed !== collapsed) setCollapsed(nowCollapsed)
}
