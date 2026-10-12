import { Component, type ReactNode } from "react"

/** Isolates a render/init failure to the non-interactive Canvas art surface. */
export class CanvasEffectBoundary extends Component<
  { children: ReactNode; fallback: ReactNode; onFailure: () => void },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch() {
    this.props.onFailure()
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}
