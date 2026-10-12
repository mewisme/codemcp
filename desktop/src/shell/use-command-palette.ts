import { useEffect, useState } from "react"

export function useDesktopCommandPalette() {
  const [commandOpen, setCommandOpen] = useState(false)

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        setCommandOpen((open) => !open)
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    const handleOpenCommand = () => setCommandOpen(true)
    window.addEventListener("desktop:open-command", handleOpenCommand)
    return () => {
      window.removeEventListener("keydown", handleKeyDown)
      window.removeEventListener("desktop:open-command", handleOpenCommand)
    }
  }, [])

  return { commandOpen, setCommandOpen }
}
