import { Component, type ErrorInfo, type ReactNode } from "react"

import { Button } from "@/components/ui/button"

interface RootErrorBoundaryState {
  error: Error | null
}

/**
 * Last-resort boundary for the whole Desktop shell. Without it an uncaught
 * render error unmounts the React root and leaves an empty dark window with no
 * hint of what failed. It shows the message, offers a retry and reload, and in
 * development retries by itself after the next Vite update so fixing the broken
 * module recovers the window without a manual reload.
 */
export class DesktopRootErrorBoundary extends Component<
  { children: ReactNode },
  RootErrorBoundaryState
> {
  state: RootErrorBoundaryState = { error: null }

  private disposeHotReset?: () => void

  static getDerivedStateFromError(error: unknown): RootErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  componentDidMount() {
    const hot = import.meta.hot
    if (!hot) return
    hot.on("vite:afterUpdate", this.reset)
    this.disposeHotReset = () => hot.off?.("vite:afterUpdate", this.reset)
  }

  componentWillUnmount() {
    this.disposeHotReset?.()
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Desktop shell render failed", error, info.componentStack)
  }

  private reset = () => {
    if (this.state.error) this.setState({ error: null })
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div
        role="alert"
        data-desktop-root-error
        className="flex h-svh flex-col items-center justify-center gap-3 bg-background px-6 text-center text-sm text-foreground"
      >
        <p className="font-medium">Desktop failed to render</p>
        <p className="max-w-xl break-words text-muted-foreground">
          {error.message || "Unknown error"}
        </p>
        <div className="flex gap-2">
          <Button variant="outline" onClick={this.reset}>
            Try again
          </Button>
          <Button onClick={() => window.location.reload()}>Reload</Button>
        </div>
      </div>
    )
  }
}
