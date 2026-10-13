import { useEffect, useRef, useState } from "react"

import {
  assertMatchingAgentDetail,
  getOperatorAgent,
  type OperatorAgent,
} from "../client"

function errorText(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}

// Single detail selection and request epoch, scoped to this page and runtime binding.
export function useAgentDetails({
  targetId,
  connected,
  generation,
  runId,
  onResetMessage,
}: {
  targetId?: string
  connected: boolean
  generation?: number
  runId?: string
  onResetMessage: () => void
}) {
  const [rawSelected, setSelected] = useState<OperatorAgent | null>(null)
  const [selectedBinding, setSelectedBinding] = useState("")
  const binding = `${targetId ?? ""}:${generation ?? ""}:${runId ?? ""}:${connected}`
  const selected = selectedBinding === binding ? rawSelected : null
  const [details, setDetails] = useState<Record<string, unknown> | null>(null)
  const [detailsBusy, setDetailsBusy] = useState(false)
  const [detailsError, setDetailsError] = useState("")
  const detailRequest = useRef(0)
  async function requestDetails(agent: OperatorAgent, select: boolean) {
    if (!targetId || !connected) return
    const current = ++detailRequest.current
    if (select) {
      setSelectedBinding(binding)
      setSelected(agent)
      onResetMessage()
    }
    setDetails(null)
    setDetailsBusy(true)
    setDetailsError("")
    try {
      const response = await getOperatorAgent(targetId, agent.id, {
        generation,
        runId,
      })
      const result = assertMatchingAgentDetail(response, agent)
      if (detailRequest.current === current) setDetails(result)
    } catch (cause) {
      if (detailRequest.current === current) setDetailsError(errorText(cause))
    } finally {
      if (detailRequest.current === current) setDetailsBusy(false)
    }
  }

  function showDetails(agent: OperatorAgent) {
    return requestDetails(agent, true)
  }

  function retryDetails() {
    // Use the existing canonical read; never create a second result store.
    // A replacement runtime invalidates selected before this can be invoked.
    if (!selected || detailsBusy) return
    return requestDetails(selected, false)
  }

  function closeDetails() {
    detailRequest.current += 1
    setSelected(null)
    setDetails(null)
    setDetailsError("")
    onResetMessage()
  }

  useEffect(() => {
    const current = ++detailRequest.current
    queueMicrotask(() => {
      if (current !== detailRequest.current) return
      setSelected(null)
      setDetails(null)
      setDetailsBusy(false)
      setDetailsError("")
    })
    return () => {
      detailRequest.current += 1
    }
  }, [targetId, generation, runId, connected])

  return {
    selected,
    setSelected,
    details,
    setDetails,
    detailsBusy,
    detailsError,
    showDetails,
    retryDetails,
    closeDetails,
  }
}
