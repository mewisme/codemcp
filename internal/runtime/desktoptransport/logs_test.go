package desktoptransport

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/logger"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	runtimeevent "go.mewis.me/codemcp/internal/runtime/event"
)

func TestDesktopLogsQueryPagesDurableJournalWithoutDuplicateOrDrift(t *testing.T) {
	journal := newDesktopLogsJournal(t, runtimeevent.Options{})
	base := time.Now().UTC().Add(-time.Minute)
	for index := 1; index <= 5; index++ {
		if err := journal.Append(runtimeevent.Event{
			Sequence: uint64(index), Time: base.Add(time.Duration(index) * time.Second),
			RunID: "run_current", Level: "info", Kind: "info", Name: "desktop.test",
			Component: "TEST", Message: "entry",
		}); err != nil {
			t.Fatal(err)
		}
	}

	first := queryLogs(t, journal, "run_current", LogsQueryRequest{Limit: 2})
	if len(first.Events) != 2 || first.Events[0].Sequence != 4 || first.Events[1].Sequence != 5 ||
		!first.HasMore || first.NextCursor == "" {
		t.Fatalf("first=%#v", first)
	}

	if err := journal.Append(runtimeevent.Event{
		Sequence: 6, Time: base.Add(6 * time.Second), RunID: "run_current",
		Level: "info", Kind: "info", Name: "desktop.test", Component: "TEST", Message: "new",
	}); err != nil {
		t.Fatal(err)
	}
	second := queryLogs(t, journal, "run_current", LogsQueryRequest{Limit: 2, Cursor: first.NextCursor})
	if len(second.Events) != 2 || second.Events[0].Sequence != 2 || second.Events[1].Sequence != 3 ||
		!second.HasMore || second.NextCursor == "" {
		t.Fatalf("second=%#v", second)
	}
	third := queryLogs(t, journal, "run_current", LogsQueryRequest{Limit: 2, Cursor: second.NextCursor})
	if len(third.Events) != 1 || third.Events[0].Sequence != 1 || third.HasMore || third.NextCursor != "" {
		t.Fatalf("third=%#v", third)
	}
}

func TestDesktopLogsQueryCursorBindsFilterAndExpiresExplicitly(t *testing.T) {
	journal := newDesktopLogsJournal(t, runtimeevent.Options{})
	base := time.Now().UTC()
	for index := 1; index <= 3; index++ {
		if err := journal.Append(runtimeevent.Event{
			Sequence: uint64(index), Time: base.Add(time.Duration(index) * time.Second),
			RunID: "run_cursor", Level: "info", Kind: "info", Name: "cursor.test", Message: "entry",
		}); err != nil {
			t.Fatal(err)
		}
	}
	first := queryLogs(t, journal, "run_cursor", LogsQueryRequest{Limit: 1})
	if first.NextCursor == "" {
		t.Fatal("missing pagination cursor")
	}

	raw, _ := json.Marshal(LogsQueryRequest{Limit: 1, Cursor: first.NextCursor, Level: "error"})
	if _, err := queryDesktopLogs(t.Context(), journal, "run_cursor", raw); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("filter mismatch err=%v", err)
	}

	if err := journal.Clear(); err != nil {
		t.Fatal(err)
	}
	if err := journal.Append(runtimeevent.Event{
		Sequence: 10, Time: base.Add(10 * time.Second), RunID: "run_cursor",
		Level: "info", Kind: "info", Name: "cursor.test", Message: "replacement",
	}); err != nil {
		t.Fatal(err)
	}
	raw, _ = json.Marshal(LogsQueryRequest{Limit: 1, Cursor: first.NextCursor})
	_, err := queryDesktopLogs(t.Context(), journal, "run_cursor", raw)
	semantics := application.ErrorSemanticsOf(err)
	if semantics.Code != application.ErrorConflict || !semantics.Stale || !semantics.Retryable {
		t.Fatalf("expired cursor err=%v semantics=%#v", err, semantics)
	}
}

func TestDesktopLogsQueryDefaultsToCurrentRunUnlessAllRequested(t *testing.T) {
	journal := newDesktopLogsJournal(t, runtimeevent.Options{})
	base := time.Now().UTC()
	for _, event := range []runtimeevent.Event{
		{Sequence: 1, Time: base, RunID: "run_old", Level: "info", Kind: "info", Name: "old", Message: "old"},
		{Sequence: 1, Time: base.Add(time.Second), RunID: "run_current", Level: "info", Kind: "info", Name: "current", Message: "current"},
	} {
		if err := journal.Append(event); err != nil {
			t.Fatal(err)
		}
	}
	current := queryLogs(t, journal, "run_current", LogsQueryRequest{Limit: 10})
	if len(current.Events) != 1 || current.Events[0].RunID != "run_current" {
		t.Fatalf("current=%#v", current)
	}
	all := queryLogs(t, journal, "run_current", LogsQueryRequest{Limit: 10, All: true})
	if len(all.Events) != 2 {
		t.Fatalf("all=%#v", all)
	}
}

func TestDesktopLogsQueryIsBoundedStructuredAndPresentationNeutral(t *testing.T) {
	journal := newDesktopLogsJournal(t, runtimeevent.Options{})
	base := time.Now().UTC().Add(-time.Minute)
	secret := "sk-desktop-logs-secret-1234567890"
	for index := 1; index <= 5; index++ {
		event := runtimeevent.Event{
			Sequence: uint64(index), Time: base.Add(time.Duration(index) * time.Second),
			RunID: "run_desktop", Level: "info", Kind: "info", Name: "desktop.test",
			Component: "TEST", Message: "entry",
		}
		if index == 5 {
			event.Message = "\x1b[31mapi_key=" + secret + "\x1b[0m"
			event.Fields = []runtimeevent.Field{
				{Key: "visible", Value: "\x1b[32mok\x1b[0m", Visibility: logger.VisibilityDefault},
				{Key: "debug", Value: "private", Visibility: logger.VisibilityDebug},
			}
		}
		if err := journal.Append(event); err != nil {
			t.Fatal(err)
		}
	}

	result := queryLogs(t, journal, "run_desktop", LogsQueryRequest{Limit: 2, All: true, Components: []string{"TEST"}})
	if len(result.Events) != 2 || !result.HasMore || result.NextCursor == "" {
		t.Fatalf("result=%#v", result)
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	if len(encoded) > desktopprotocol.MaxPayloadBytes || strings.Contains(string(encoded), "\x1b[") ||
		strings.Contains(string(encoded), secret) || strings.Contains(string(encoded), "private") {
		t.Fatalf("unsafe logs result bytes=%d payload=%s", len(encoded), encoded)
	}
	if got := result.Events[len(result.Events)-1]; len(got.Fields) != 1 || got.Fields[0].Value != "ok" {
		t.Fatalf("public event=%#v", got)
	}
}

func TestDesktopLogsQueryRejectsUnknownAndUnboundedFilters(t *testing.T) {
	journal := newDesktopLogsJournal(t, runtimeevent.Options{})
	for _, raw := range []json.RawMessage{
		json.RawMessage(`{"limit":-1}`),
		json.RawMessage(`{"unknown":true}`),
		json.RawMessage(`{"grep":"` + strings.Repeat("x", maxLogFilterBytes+1) + `"}`),
	} {
		_, err := queryDesktopLogs(t.Context(), journal, "run_test", raw)
		if application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
			t.Fatalf("raw=%s err=%v", raw, err)
		}
	}
}

func TestDesktopLogsQueryClampsResultCountAndPayloadSize(t *testing.T) {
	request := LogsQueryRequest{Limit: maxLogsQueryLimit + 500}
	if err := validateLogsQueryRequest(&request); err != nil {
		t.Fatal(err)
	}
	if request.Limit != maxLogsQueryLimit {
		t.Fatalf("limit=%d", request.Limit)
	}
	query := runtimeevent.Query{RunID: "run_large"}
	filterHash, err := logsFilterHash(query, LogsQueryRequest{})
	if err != nil {
		t.Fatal(err)
	}
	anchor := runtimeevent.Event{RunID: "run_large", Sequence: 1}
	result := finalizeLogsQueryResult(LogsQueryResult{
		Events: []runtimeevent.Event{{
			Version: runtimeevent.Version, Sequence: 1, Time: time.Now().UTC(),
			RunID: "run_large", Level: "info", Kind: "info", Name: "large",
			Message: strings.Repeat("x", desktopprotocol.MaxPayloadBytes),
		}},
		HasMore: true,
	}, filterHash, query, &anchor)
	data, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	if len(data) > desktopprotocol.MaxPayloadBytes || len(result.Events) != 0 ||
		result.OversizedOmitted != 1 || !result.HasMore {
		t.Fatalf("result=%#v bytes=%d", result, len(data))
	}
}

func TestDesktopLogsQueryUsesCanonicalQueryValidation(t *testing.T) {
	journal := newDesktopLogsJournal(t, runtimeevent.Options{})
	raw, _ := json.Marshal(LogsQueryRequest{Level: "trace"})
	_, err := queryDesktopLogs(t.Context(), journal, "run_test", raw)
	if application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("invalid level err=%v", err)
	}
}

func queryLogs(t *testing.T, journal *runtimeevent.Journal, currentRun string, request LogsQueryRequest) LogsQueryResult {
	t.Helper()
	raw, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	result, err := queryDesktopLogs(t.Context(), journal, currentRun, raw)
	if err != nil {
		t.Fatal(err)
	}
	return result
}

func newDesktopLogsJournal(t *testing.T, options runtimeevent.Options) *runtimeevent.Journal {
	t.Helper()
	journal, err := runtimeevent.NewJournal(t.TempDir(), options)
	if err != nil {
		t.Fatal(err)
	}
	return journal
}
