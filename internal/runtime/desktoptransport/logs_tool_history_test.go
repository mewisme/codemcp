package desktoptransport

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/logger"
	runtimeevent "go.mewis.me/codemcp/internal/runtime/event"
)

func TestDesktopToolHistoryPagesVerboseCallsWithoutExposingOtherVerboseEvents(t *testing.T) {
	journal := newDesktopLogsJournal(t, runtimeevent.Options{})
	base := time.Now().UTC().Add(-time.Minute)
	for i := 1; i <= 125; i++ {
		name := "tool.call.completed"
		if i%4 == 0 {
			name = "tool.call.started"
		}
		if i%4 == 1 {
			name = "tool.call.failed"
		}
		if i%4 == 2 {
			name = "tool.call.cancelled"
		}
		status := "success"
		if name == "tool.call.started" {
			status = "running"
		}
		if name == "tool.call.failed" {
			status = "error"
		}
		if name == "tool.call.cancelled" {
			status = "cancelled"
		}
		event := runtimeevent.Event{
			Sequence: uint64(i), Time: base.Add(time.Duration(i) * time.Millisecond), RunID: "run_tools",
			Level: "info", Kind: "info", Name: name, Visibility: logger.VisibilityVerbose,
			Component: "TOOL", Message: "safe call", WorkspaceID: "workspace_a", Tool: "run_command", Status: status,
			Fields: []runtimeevent.Field{
				{Key: "call_id", Value: fmt.Sprintf("call_%03d", i)},
				{Key: "status", Value: status},
				{Key: "request", Value: "private request payload", Visibility: logger.VisibilityDebug},
			},
		}
		if err := journal.Append(event); err != nil {
			t.Fatal(err)
		}
	}
	for _, event := range []runtimeevent.Event{
		{Sequence: 126, Time: base.Add(126 * time.Millisecond), RunID: "run_tools", Level: "info", Kind: "info", Name: "internal.secret", Visibility: logger.VisibilityVerbose, Message: "private verbose event"},
		{Sequence: 127, Time: base.Add(127 * time.Millisecond), RunID: "run_tools", Level: "info", Kind: "info", Name: "tool.call.internal", Visibility: logger.VisibilityVerbose, Message: "private tool details"},
	} {
		if err := journal.Append(event); err != nil {
			t.Fatal(err)
		}
	}
	for _, request := range []LogsQueryRequest{
		{All: true, Limit: 200},
		{All: true, Limit: 200, Event: "*"},
		{All: true, Limit: 200, Event: "tool.call.*extra"},
		{All: true, Limit: 200, Tool: "run_command"},
	} {
		result := queryLogs(t, journal, "run_tools", request)
		for _, event := range result.Events {
			if event.Visibility == logger.VisibilityVerbose {
				t.Fatalf("verbose leaked for filter %#v: %#v", request, event)
			}
		}
	}
	collected := map[string]bool{}
	cursor := ""
	for pageIndex := 0; pageIndex < 10; pageIndex++ {
		page := queryLogs(t, journal, "run_tools", LogsQueryRequest{All: true, Event: "tool.call.*", Tool: "run_command", Limit: 29, Cursor: cursor})
		for _, event := range page.Events {
			if event.Name == "tool.call.internal" || strings.Contains(event.Message, "private") {
				t.Fatalf("unsafe event: %#v", event)
			}
			callID := ""
			for _, field := range event.Fields {
				if field.Key == "call_id" {
					callID = fmt.Sprint(field.Value)
				}
				if field.Key == "request" {
					t.Fatalf("debug field exposed: %#v", event)
				}
			}
			if callID == "" || event.Status == "" || collected[callID] {
				t.Fatalf("invalid or repeated event: %#v", event)
			}
			collected[callID] = true
		}
		if !page.HasMore {
			break
		}
		if page.NextCursor == "" {
			t.Fatal("missing history cursor")
		}
		cursor = page.NextCursor
	}
	if len(collected) != 125 {
		t.Fatalf("got %d tool events, expected 125", len(collected))
	}
}
