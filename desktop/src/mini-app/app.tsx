import { useCallback, useEffect, useRef, useState } from "react"

import { useIsMobile } from "@/hooks/use-mobile"

import { MiniAppActivityView } from "./activity-view"
import { MiniAppDetailPage } from "./detail-page"
import { useMiniAppFeed } from "./feed"
import { useMiniAppSelectors } from "./filter-state"
import { LoadingShell, Unavailable } from "./rows"
import { filterLabel, miniAppLaunchTarget, resolveSelected } from "./selectors"
import { useMiniAppSession } from "./session"
import type { MiniAppFeed } from "./stream"
import {
  bindBackButton,
  bindMainButtonState,
  bindSecondaryButton,
  bindSettingsButton,
  confirmTelegramAction,
  hideTelegramKeyboard,
  setTelegramVerticalSwipesEnabled,
  telegramHaptic,
  telegramNativeControls,
} from "./telegram"
import type { FilterMode, SelectedItem } from "./types"

export function MiniApp() {
  const isMobile = useIsMobile()
  const [launchTarget] = useState<SelectedItem | null>(() =>
    miniAppLaunchTarget(window.location.href)
  )
  const [activeFeed, setActiveFeed] = useState<MiniAppFeed>(
    () => launchTarget?.feed ?? "runtime"
  )
  const {
    initData,
    authenticated,
    authError,
    telegramActive,
    setTelegramActive,
    preferences,
    setPreferences,
  } = useMiniAppSession(launchTarget, setActiveFeed)
  const {
    connection,
    setConnection,
    streamError,
    setStreamError,
    setReconnectKey,
    runtimeEvents,
    executions,
    executionEvents,
    toolRecords,
    toolEvents,
    cursorRef,
    retryRef,
  } = useMiniAppFeed({
    initData,
    authenticated,
    authError,
    telegramActive,
    activeFeed,
    setTelegramActive,
  })
  const [paused, setPaused] = useState(false)
  const [pauseCursor, setPauseCursor] = useState(0)
  const [query, setQuery] = useState("")
  const [filter, setFilter] = useState<FilterMode>("all")
  const [scope, setScope] = useState("all")
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [selected, setSelected] = useState<SelectedItem | null>(
    () => launchTarget
  )
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [clearCursor, setClearCursor] = useState<Record<MiniAppFeed, number>>({
    runtime: 0,
    executions: 0,
    tools: 0,
  })
  const listTopRef = useRef<HTMLDivElement | null>(null)
  const nativeControls = telegramNativeControls()

  const changeFeed = useCallback(
    (feed: MiniAppFeed) => {
      if (feed === activeFeed) return
      setPaused(false)
      setPauseCursor(0)
      setFilter("all")
      setScope("all")
      setQuery("")
      setFiltersOpen(false)
      setSelected(null)
      setConnection("connecting")
      setStreamError("")
      retryRef.current = 0
      setActiveFeed(feed)
    },
    [activeFeed, retryRef, setConnection, setStreamError]
  )

  const {
    visibleCursor,
    executionSequenceByID,
    scopes,
    filteredRuntime,
    filteredExecutions,
    filteredTools,
  } = useMiniAppSelectors({
    activeFeed,
    runtimeEvents,
    executions,
    executionEvents,
    toolRecords,
    paused,
    pauseCursor,
    clearCursor,
    filter,
    scope,
    query,
  })

  const clearView = useCallback(() => {
    const feed = activeFeed
    const cursor = cursorRef.current[feed]
    setClearCursor((value) => ({ ...value, [feed]: cursor }))
    setSelected(null)
    telegramHaptic("medium")
  }, [activeFeed, cursorRef])

  const requestClearView = useCallback(() => {
    void confirmTelegramAction(
      "Clear the current Mini App activity view? New events will continue to appear."
    ).then((confirmed) => {
      if (confirmed) clearView()
    })
  }, [clearView])

  const togglePause = useCallback(() => {
    if (paused) {
      setPaused(false)
      setPauseCursor(0)
      requestAnimationFrame(() =>
        listTopRef.current?.scrollIntoView?.({
          block: "start",
          behavior: "smooth",
        })
      )
    } else {
      setPauseCursor(cursorRef.current[activeFeed])
      setPaused(true)
    }
    telegramHaptic()
  }, [activeFeed, paused, cursorRef])

  const reconnect = useCallback(() => {
    retryRef.current = 0
    setConnection("reconnecting")
    setReconnectKey((value) => value + 1)
  }, [retryRef, setConnection, setReconnectKey])

  const mainAction = useCallback(() => {
    if (connection === "suspended") return
    if (connection === "live") togglePause()
    else reconnect()
  }, [connection, togglePause, reconnect])

  const closeOverlay = useCallback(() => {
    if (settingsOpen) setSettingsOpen(false)
    else if (selected) setSelected(null)
  }, [selected, settingsOpen])

  const nativeListActionsVisible =
    authenticated && !(isMobile && Boolean(selected || settingsOpen))

  useEffect(
    () => bindBackButton(Boolean(selected || settingsOpen), closeOverlay),
    [selected, settingsOpen, closeOverlay]
  )
  useEffect(
    () =>
      bindSettingsButton(
        () => setSettingsOpen(true),
        !(isMobile && Boolean(selected))
      ),
    [isMobile, selected]
  )
  useEffect(
    () =>
      bindMainButtonState(
        connection === "live"
          ? paused
            ? "Back to live"
            : "Pause live"
          : connection === "suspended"
            ? "Mini App inactive"
            : "Reconnect",
        nativeListActionsVisible,
        mainAction,
        {
          active: connection !== "suspended",
          progress:
            connection === "connecting" || connection === "reconnecting",
          shine: connection === "disconnected",
        }
      ),
    [connection, paused, nativeListActionsVisible, mainAction]
  )
  useEffect(
    () =>
      bindSecondaryButton(
        "Clear view",
        nativeListActionsVisible,
        requestClearView
      ),
    [nativeListActionsVisible, requestClearView]
  )

  useEffect(() => {
    const overlayOpen = Boolean((isMobile && selected) || settingsOpen)
    setTelegramVerticalSwipesEnabled(!overlayOpen)
    return () => setTelegramVerticalSwipesEnabled(true)
  }, [isMobile, selected, settingsOpen])

  useEffect(() => {
    if (!preferences.autoFollow || paused || connection !== "live") return
    listTopRef.current?.scrollIntoView?.({ block: "start" })
  }, [
    runtimeEvents.length,
    executionEvents.length,
    toolEvents.length,
    preferences.autoFollow,
    paused,
    connection,
  ])

  const openDetail = (item: SelectedItem) => {
    setSelected(item)
    telegramHaptic()
  }

  const submitFilters = (event: React.FormEvent) => {
    event.preventDefault()
    hideTelegramKeyboard()
  }

  if (authError) return <Unavailable message={authError} />
  if (!authenticated) return <LoadingShell />
  if (typeof WebSocket === "undefined")
    return (
      <Unavailable message="Realtime streaming is unavailable in this Telegram client" />
    )

  const count =
    activeFeed === "runtime"
      ? filteredRuntime.length
      : activeFeed === "executions"
        ? filteredExecutions.length
        : filteredTools.length
  const availableCount =
    activeFeed === "runtime"
      ? runtimeEvents.filter(
          (event) =>
            (event.sequence || 0) > clearCursor.runtime &&
            (event.sequence || 0) <= visibleCursor
        ).length
      : activeFeed === "executions"
        ? executions.filter((item) => {
            const sequence = executionSequenceByID.get(item.id) || 0
            return (
              sequence > clearCursor.executions && sequence <= visibleCursor
            )
          }).length
        : toolRecords.filter(
            (record) =>
              (record.latest.sequence || 0) > clearCursor.tools &&
              (record.latest.sequence || 0) <= visibleCursor
          ).length
  const activeFilterCount = Number(filter !== "all") + Number(scope !== "all")
  const hasFilterInput =
    Boolean(query.trim()) || filter !== "all" || scope !== "all"
  const activeFilterSummary = [
    filter !== "all" ? filterLabel(filter, activeFeed) : "",
    scope !== "all" ? scope : "",
  ]
    .filter(Boolean)
    .join(" · ")
  const selectedDetail = selected
    ? resolveSelected(
        selected,
        runtimeEvents,
        executions,
        executionEvents,
        toolRecords
      )
    : null

  if (isMobile && selected) {
    return (
      <MiniAppDetailPage
        selected={selected}
        detail={selectedDetail}
        executionEvents={executionEvents}
        nativeControls={nativeControls}
        onClose={() => setSelected(null)}
      />
    )
  }

  return (
    <MiniAppActivityView
      {...{
        listTopRef,
        connection,
        paused,
        nativeControls,
        mainAction,
        requestClearView,
        settingsOpen,
        setSettingsOpen,
        streamError,
        reconnect,
        activeFeed,
        changeFeed,
        submitFilters,
        query,
        setQuery,
        filter,
        setFilter,
        scope,
        setScope,
        isMobile,
        filtersOpen,
        setFiltersOpen,
        activeFilterCount,
        activeFilterSummary,
        count,
        scopes,
        preferences,
        setPreferences,
        filteredRuntime,
        filteredExecutions,
        filteredTools,
        selected,
        setSelected,
        openDetail,
        availableCount,
        hasFilterInput,
        clearCursor,
        selectedDetail,
        executionEvents,
      }}
    />
  )
}
