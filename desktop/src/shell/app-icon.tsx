import iconUrl from "../../src-tauri/icons/icon.png"

export function DesktopAppIcon({
  className = "size-8",
}: {
  className?: string
}) {
  return <img src={iconUrl} alt="CodeMCP icon" className={className} />
}
