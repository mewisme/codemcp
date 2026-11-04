const MIN_TAB_WIDTH = 28
export const MAX_TAB_WIDTH = 192
const OVERFLOW_WIDTH = 30

export function managedAgentTabLayout(
  count: number,
  activeIndex: number,
  width: number | null
) {
  if (width === null || count === 0) {
    return {
      indices: Array.from({ length: count }, (_, index) => index),
      activeWidth: null,
      inactiveWidth: null,
      overflow: false,
    }
  }
  const overflow = count * MIN_TAB_WIDTH > width
  const available = Math.max(0, width - (overflow ? OVERFLOW_WIDTH : 0))
  const capacity = overflow
    ? Math.max(1, Math.floor(available / MIN_TAB_WIDTH))
    : count
  const active = Math.max(0, Math.min(activeIndex, count - 1))
  const start = Math.max(0, Math.min(active - capacity + 1, count - capacity))
  const indices = Array.from({ length: capacity }, (_, index) => start + index)
  const activeWidth = Math.max(
    MIN_TAB_WIDTH,
    Math.min(MAX_TAB_WIDTH, available - MIN_TAB_WIDTH * (capacity - 1))
  )
  return {
    indices,
    activeWidth,
    inactiveWidth:
      capacity > 1 ? (available - activeWidth) / (capacity - 1) : null,
    overflow,
  }
}