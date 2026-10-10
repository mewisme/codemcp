import { useEffect } from "react"
import { toast } from "sonner"

/** Present changing setup failures once, without leaving transient banners in the layout. */
export function useSetupErrorToast(
  id: string,
  error: string,
  onRetry?: () => void
) {
  useEffect(() => {
    if (!error) {
      toast.dismiss(id)
      return
    }
    toast.error(error, {
      id,
      duration: Infinity,
      ...(onRetry ? { action: { label: "Retry", onClick: onRetry } } : {}),
    })
    return () => {
      toast.dismiss(id)
    }
  }, [id, error, onRetry])
}
