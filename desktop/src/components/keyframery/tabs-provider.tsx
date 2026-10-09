import { useEffect, useState, type ReactNode } from "react"

import { Cuts } from "./cuts"

function reducedMotionPreferred() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  )
}

/**
 * Enable the shared Keyframery tab transitions in non-Desktop surfaces.
 * Desktop already mounts Cuts through DesktopMotionProvider; do not stack
 * another engine on that root. Honor OS reduced motion and missing WAAPI.
 */
export function KeyframeryTabsProvider({ children }: { children: ReactNode }) {
  const [reducedMotion, setReducedMotion] = useState(reducedMotionPreferred)

  useEffect(() => {
    const query = window.matchMedia?.("(prefers-reduced-motion: reduce)")
    if (!query) return
    const update = () => setReducedMotion(query.matches)
    query.addEventListener?.("change", update)
    return () => query.removeEventListener?.("change", update)
  }, [])

  const enabled =
    !reducedMotion &&
    typeof Element !== "undefined" &&
    typeof Element.prototype.animate === "function"

  return (
    <>
      <Cuts
        enabled={enabled}
        tabs="fade"
        dialog="none"
        sheet="none"
        drawer="none"
        toast="none"
        responses="none"
      />
      {children}
    </>
  )
}
