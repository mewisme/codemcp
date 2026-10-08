package page

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"

	"go.mewis.me/codemcp/internal/runtime/activity"
)

func TestToolCallTimelineViewToggleHydratesExistingRecordsWithoutNewEvents(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	page, err := NewToolCallLogsRoute(t.Context(), "")
	if err != nil {
		t.Fatal(err)
	}
	defer page.Close()
	page.tools.generation = 4
	page.tools.viewport.SetWidth(90)
	for i := 0; i < 8; i++ {
		page.tools.events = append(page.tools.events, activity.Event{
			Sequence: uint64(i + 1), CallID: fmt.Sprintf("call_%02d", i),
			Kind: string(activity.EventToolCall), Phase: "finish", Tool: "read_file",
			Status: "ok", Timestamp: time.Now(),
		})
	}

	updated, cmd := page.Update(tea.KeyPressMsg{Code: 'v', Text: "v"})
	page = updated.(*LogsPage)
	if page.view != logsViewTimeline || cmd == nil {
		t.Fatalf("view=%s hydrate command=%v", page.view, cmd)
	}
	if got := len(page.tools.detailPending); got != len(page.tools.renderWindow) || got > toolCallTimelineDetailConcurrency || got == 0 {
		t.Fatalf("initial detail requests=%d visible prefetch=%d concurrency=%d", got, len(page.tools.renderWindow), toolCallTimelineDetailConcurrency)
	}
	if !strings.Contains(ansi.Strip(page.tools.render.Content), "Loading canonical request/response detail") {
		t.Fatal("expected placeholders before the first detail completes")
	}

	latest := page.tools.events[len(page.tools.events)-1]
	updated, _ = page.Update(logsToolCallDetailMsg{
		generation: page.tools.generation, id: latest.CallID,
		detail: activity.ToolCallDetail{Event: latest,
			Request:  map[string]any{"arguments": map[string]any{"path": "hydrated-file"}},
			Response: map[string]any{"result": "hydrated-response"},
		},
	})
	page = updated.(*LogsPage)
	plain := ansi.Strip(page.tools.render.Content)
	if !strings.Contains(plain, "hydrated-file") || !strings.Contains(plain, "hydrated-response") {
		t.Fatalf("canonical detail did not replace placeholder: %s", plain)
	}
	// A completed request only refills when another record enters the prefetch window.
	// Already-running requests can finish after a block leaves the prefetch region.
}

func TestToolCallTimelineHydrationTracksViewportAndOnePagePrefetch(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	page, err := NewToolCallLogsRoute(t.Context(), "")
	if err != nil {
		t.Fatal(err)
	}
	defer page.Close()
	page.view = logsViewTimeline
	page.tools.generation = 9
	page.tools.viewport.SetWidth(90)
	page.tools.viewport.SetHeight(6)
	for i := 0; i < 30; i++ {
		page.tools.events = append(page.tools.events, activity.Event{
			Sequence: uint64(i + 1), CallID: fmt.Sprintf("call_%02d", i),
			Kind: string(activity.EventToolCall), Phase: "finish",
			Tool: "read_file", Status: "ok", Timestamp: time.Now(),
		})
	}
	page.refreshToolCallView()
	verifyToolCallViewportWindow(t, page)
	if len(page.tools.renderWindow) == 0 || len(page.tools.renderWindow) >= len(page.tools.events) {
		t.Fatalf("viewport prefetch has %d of %d records", len(page.tools.renderWindow), len(page.tools.events))
	}
	if _, ok := page.tools.renderWindow["call_00"]; ok {
		t.Fatal("oldest record was incorrectly prefetched at bottom of timeline")
	}
	page.toolCallTimelineHydrateCmd()
	if len(page.tools.detailPending) == 0 || len(page.tools.detailPending) > toolCallTimelineDetailConcurrency {
		t.Fatalf("invalid hydration batch size: %d", len(page.tools.detailPending))
	}
	for id := range page.tools.detailPending {
		if _, ok := page.tools.renderWindow[id]; !ok {
			t.Fatalf("offscreen fetch was scheduled: %s", id)
		}
	}

	oldest := page.tools.events[0]
	page.tools.details[oldest.CallID] = activity.ToolCallDetail{Event: oldest,
		Request: map[string]any{"arguments": map[string]any{"path": "cached-cold-record"}},
	}
	page.refreshToolCallView()
	if strings.Contains(ansi.Strip(page.tools.render.Content), "cached-cold-record") {
		t.Fatal("cached record rendered outside viewport prefetch")
	}
	// Simulate completion of the first batch before scrolling into a new window.
	page.tools.detailPending = map[string]bool{}
	page.tools.viewport.GotoTop()
	page.tools.paused = true
	_, _ = page.Update(tea.KeyPressMsg{Code: tea.KeyHome})
	settleToolCallScrollForTest(page)
	// The cached oldest record may cover the whole prefetch area, so no
	// additional request is necessary until the viewport moves again.
	verifyToolCallViewportWindow(t, page)
	if _, ok := page.tools.renderWindow[oldest.CallID]; !ok {
		t.Fatal("oldest record was not prefetched after scroll")
	}
	if !strings.Contains(ansi.Strip(page.tools.render.Content), "cached-cold-record") {
		t.Fatal("cached canonical block did not render after entering viewport")
	}
	page.tools.viewport.GotoBottom()
	page.tools.paused = false
	page.maybeExpandToolCallTimeline()
	verifyToolCallViewportWindow(t, page)
	if strings.Contains(ansi.Strip(page.tools.render.Content), "cached-cold-record") {
		t.Fatal("canonical block remained rendered after leaving prefetch window")
	}
}

func TestToolCallTimelineResizeRecomputesViewportPrefetch(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	page, err := NewToolCallLogsRoute(t.Context(), "")
	if err != nil {
		t.Fatal(err)
	}
	defer page.Close()
	page.view = logsViewTimeline
	for i := 0; i < 35; i++ {
		page.tools.events = append(page.tools.events, activity.Event{
			Sequence: uint64(i + 1), CallID: fmt.Sprintf("resize_%02d", i),
			Kind: string(activity.EventToolCall), Tool: "read_file", Phase: "finish",
			Status: "ok", Timestamp: time.Now(),
		})
	}
	_, smallCmd := page.Update(tea.WindowSizeMsg{Width: 100, Height: 24})
	if smallCmd == nil {
		t.Fatal("initial terminal resize did not schedule canonical hydration")
	}
	verifyToolCallViewportWindow(t, page)
	smallHeight, smallCount := page.tools.viewport.Height(), len(page.tools.renderWindow)

	_, _ = page.Update(tea.WindowSizeMsg{Width: 100, Height: 55})
	verifyToolCallViewportWindow(t, page)
	if page.tools.viewport.Height() <= smallHeight || len(page.tools.renderWindow) <= smallCount {
		t.Fatalf("resized viewport=%d->%d prefetched=%d->%d", smallHeight, page.tools.viewport.Height(), smallCount, len(page.tools.renderWindow))
	}
}

func TestToolCallTimelineWheelScrollsImmediatelyAndCoalescesRender(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	page, err := NewToolCallLogsRoute(t.Context(), "")
	if err != nil {
		t.Fatal(err)
	}
	defer page.Close()
	page.view = logsViewTimeline
	page.tools.generation = 11
	page.tools.viewport.SetWidth(90)
	page.tools.viewport.SetHeight(8)
	for i := 0; i < 40; i++ {
		page.tools.events = append(page.tools.events, activity.Event{
			Sequence: uint64(i + 1), CallID: fmt.Sprintf("wheel_%02d", i),
			Kind: string(activity.EventToolCall), Phase: "finish",
			Tool: "run_command", Status: "success", Timestamp: time.Now(),
		})
	}
	page.refreshToolCallView()
	initialContent := page.tools.render.Content
	initialOffset := page.tools.viewport.YOffset()
	if initialOffset < 12 {
		t.Fatalf("not enough content to test wheel scrolling: y=%d", initialOffset)
	}
	_, cmd := page.Update(logsTimelineMouseMsg{Tab: logsTabToolCalls, Wheel: -1})
	if cmd == nil || page.tools.viewport.YOffset() != initialOffset-3 {
		t.Fatalf("wheel did not scroll immediately by three lines: from=%d to=%d cmd=%v", initialOffset, page.tools.viewport.YOffset(), cmd)
	}
	if page.tools.render.Content != initialContent || !page.tools.scrollPending {
		t.Fatal("wheel eagerly rebuilt canonical content rather than deferring it")
	}
	firstRevision := page.tools.scrollRevision
	_, secondCmd := page.Update(logsTimelineMouseMsg{Tab: logsTabToolCalls, Wheel: -1})
	if secondCmd != nil || page.tools.viewport.YOffset() != initialOffset-6 {
		t.Fatalf("second wheel queued redundant work or failed to move: cmd=%v y=%d", secondCmd, page.tools.viewport.YOffset())
	}
	if page.tools.scrollRevision != firstRevision+1 || page.tools.render.Content != initialContent {
		t.Fatal("wheel burst rebuilt content before scroll settled")
	}
	_, retry := page.Update(logsToolCallScrollSettleMsg{generation: 11, revision: firstRevision})
	if retry == nil || !page.tools.scrollPending || page.tools.render.Content != initialContent {
		t.Fatal("stale scroll-settle message interrupted an active wheel burst")
	}
	settleToolCallScrollForTest(page)
	if page.tools.scrollPending {
		t.Fatal("latest scroll-settle message failed to reconcile viewport")
	}
	verifyToolCallViewportWindow(t, page)
}

func TestToolCallTimelineRepeatedViewsKeepStickyViewportHeightStable(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	page, err := NewToolCallLogsRoute(t.Context(), "")
	if err != nil {
		t.Fatal(err)
	}
	defer page.Close()
	page.view = logsViewTimeline
	page.tools.viewport.SetWidth(90)
	for i := 0; i < 4; i++ {
		page.tools.events = append(page.tools.events, activity.Event{
			Sequence: uint64(i + 1), CallID: fmt.Sprintf("stable_%02d", i),
			Kind: string(activity.EventToolCall), Phase: "finish",
			Tool: "read_file", Status: "success", Timestamp: time.Now(),
		})
	}
	page.refreshToolCallView()
	page.tools.viewport.SetYOffset(3)
	page.tools.paused = true
	page.View(100, 26)
	firstHeight := page.tools.viewport.Height()
	for i := 0; i < 8; i++ {
		page.View(100, 26)
		if page.tools.viewport.Height() != firstHeight {
			t.Fatalf("viewport oscillated across consecutive Views: %d -> %d", firstHeight, page.tools.viewport.Height())
		}
	}
}

func verifyToolCallViewportWindow(t *testing.T, page *LogsPage) {
	t.Helper()
	records := page.visibleToolCallTimelineRecords()
	top, height := page.tools.viewport.YOffset(), max(1, page.tools.viewport.Height())
	low, high := max(0, top-height), top+2*height
	for index, segment := range page.tools.render.Segments {
		if index >= len(records) {
			t.Fatalf("more rendered segments than records")
		}
		_, loaded := page.tools.renderWindow[records[index].CallID]
		intersects := segment.EndLine >= low && segment.StartLine < high
		if loaded != intersects {
			t.Fatalf("call=%s hot=%t intersects=%t lines=[%d,%d] viewport=[%d,%d] prefetch=[%d,%d]", records[index].CallID, loaded, intersects, segment.StartLine, segment.EndLine, top, top+height, low, high)
		}
	}
}

func TestToolCallTimelineExpandedHistoryHydratesWhilePaused(t *testing.T) {
	for _, interaction := range []string{"keyboard", "mouse"} {
		t.Run(interaction, func(t *testing.T) {
			t.Setenv("CM_CONFIG_DIR", t.TempDir())
			page, err := NewToolCallLogsRoute(t.Context(), "")
			if err != nil {
				t.Fatal(err)
			}
			defer page.Close()
			page.view, page.tools.paused = logsViewTimeline, true
			page.tools.generation = 7
			page.tools.viewport.SetWidth(90)
			page.tools.viewport.SetHeight(8)
			for i := 0; i < 60; i++ {
				event := activity.Event{
					Sequence: uint64(i + 1), CallID: fmt.Sprintf("call_%02d", i),
					Kind: string(activity.EventToolCall), Phase: "finish", Tool: "read_file",
					Status: "ok", Timestamp: time.Now(),
				}
				page.tools.events = append(page.tools.events, event)
				if i >= 20 {
					page.tools.details[event.CallID] = activity.ToolCallDetail{
						Event: event, Request: map[string]any{"arguments": map[string]any{"path": event.CallID}},
					}
				}
			}
			page.refreshToolCallView()
			if got := len(page.visibleToolCallTimelineRecords()); got != logsTimelinePageSize {
				t.Fatalf("initial window=%d", got)
			}
			page.tools.viewport.SetYOffset(0)
			var cmd tea.Cmd
			if interaction == "mouse" {
				_, cmd = page.Update(logsTimelineMouseMsg{Tab: logsTabToolCalls, Wheel: -1})
			} else {
				_, cmd = page.Update(tea.KeyPressMsg{Code: tea.KeyUp})
			}
			settleToolCallScrollForTest(page)
			if cmd == nil || len(page.visibleToolCallTimelineRecords()) != 60 {
				t.Fatalf("expanded window=%d hydration cmd=%v", len(page.visibleToolCallTimelineRecords()), cmd)
			}
			if !page.tools.detailPending["call_19"] {
				t.Fatalf("older record was not scheduled: pending=%v", page.tools.detailPending)
			}
			anchor := toolCallViewportTopID(page)
			event := page.tools.events[19]
			_, _ = page.Update(logsToolCallDetailMsg{
				generation: 7, id: event.CallID,
				detail: activity.ToolCallDetail{Event: event,
					Request:  map[string]any{"arguments": map[string]any{"path": "older-hydrated"}},
					Response: map[string]any{"value": "older-response"},
				},
			})
			if !page.tools.paused || toolCallViewportTopID(page) != anchor {
				t.Fatalf("detail refresh moved paused timeline: paused=%t top=%q want=%q", page.tools.paused, toolCallViewportTopID(page), anchor)
			}
			if !strings.Contains(ansi.Strip(page.tools.render.Content), "older-hydrated") {
				t.Fatal("paused timeline did not re-render newly loaded detail")
			}
		})
	}
}

func settleToolCallScrollForTest(page *LogsPage) {
	if page == nil || !page.tools.scrollPending {
		return
	}
	page.Update(logsToolCallScrollSettleMsg{
		generation: page.tools.generation,
		revision:   page.tools.scrollRevision,
	})
}

func TestToolCallTimelineDetailErrorDoesNotRetryForever(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	page, err := NewToolCallLogsRoute(t.Context(), "")
	if err != nil {
		t.Fatal(err)
	}
	defer page.Close()
	page.view = logsViewTimeline
	page.tools.generation = 3
	page.tools.events = []activity.Event{{Sequence: 1, CallID: "call_failed", Tool: "read_file", Phase: "finish", Status: "error", Timestamp: time.Now()}}
	page.refreshToolCallView()
	if cmd := page.toolCallTimelineHydrateCmd(); cmd == nil {
		t.Fatal("initial request not scheduled")
	}
	if next := page.finishToolCallDetail(logsToolCallDetailMsg{generation: 3, id: "call_failed", err: errors.New("detail unavailable")}); next != nil {
		t.Fatalf("failed detail immediately retried: %v", next)
	}
	plain := ansi.Strip(page.tools.render.Content)
	if !strings.Contains(plain, "DETAIL ERROR") || !strings.Contains(plain, "detail unavailable") {
		t.Fatalf("failed detail stayed loading: %s", plain)
	}
}

func toolCallViewportTopID(page *LogsPage) string {
	if page == nil {
		return ""
	}
	top := page.tools.viewport.YOffset()
	records := page.visibleToolCallTimelineRecords()
	for i, segment := range page.tools.render.Segments {
		if i < len(records) && segment.EndLine >= top {
			return records[i].CallID
		}
	}
	return ""
}
