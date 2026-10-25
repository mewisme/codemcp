export function desktopOverlayReady(
  native: boolean,
  route: string,
  nativeSurfaceActive: boolean,
  parkingReceipt: { path: string; ready: boolean } | null
) {
  return (
    !native ||
    (!nativeSurfaceActive &&
      parkingReceipt?.path === route &&
      parkingReceipt.ready)
  )
}
