import {
  createContext,
  useCallback,
  useContext,
  useState,
  type ReactNode,
} from "react"

// Radix portals normally mount under document.body, outside the HTML captured
// by Desktop Canvas effects. Keep their DOM within the capture subtree instead.
const CanvasPortalContext = createContext<HTMLElement | null>(null)
const CanvasPortalSetterContext = createContext<
  (node: HTMLDivElement | null) => void
>(() => {})

export function CanvasPortalProvider({ children }: { children: ReactNode }) {
  const [container, setContainer] = useState<HTMLElement | null>(null)
  const setHost = useCallback(
    (node: HTMLDivElement | null) => setContainer(node),
    []
  )
  return (
    <CanvasPortalSetterContext.Provider value={setHost}>
      <CanvasPortalContext.Provider value={container}>
        {children}
      </CanvasPortalContext.Provider>
    </CanvasPortalSetterContext.Provider>
  )
}

export function CanvasPortalHost() {
  const setHost = useContext(CanvasPortalSetterContext)
  return (
    <div
      data-desktop-canvas-portal-host
      ref={setHost}
      className="absolute top-0 left-0 z-50 size-0"
    />
  )
}

export function useCanvasPortalContainer() {
  return useContext(CanvasPortalContext) ?? undefined
}
