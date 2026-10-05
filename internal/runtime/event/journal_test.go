package event

import (
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/logger"
)

func TestJournalPersistsHiddenEventsAndSanitizesSecrets(t *testing.T) {
	journal, err := NewJournal(t.TempDir(), Options{MaxBytes: 1 << 20, MaxFiles: 3, Metadata: Metadata{RunID: "run_test", PID: 42}})
	if err != nil {
		t.Fatal(err)
	}
	event := logger.Event{Time: time.Date(2026, 8, 31, 0, 0, 0, 0, time.UTC), Level: logger.Debug, Visibility: logger.VisibilityDebug, Kind: logger.KindInfo, Name: "tool.call.started", Component: "TOOL", Message: "Bearer mcp_supersecret", Fields: []logger.Field{logger.With("workspace", "ws_test"), logger.With("tool", "run_command"), logger.With("api_key", "secret"), logger.WithDebug("status", "ok")}}
	if err := journal.WriteEvent(event); err != nil {
		t.Fatal(err)
	}
	var got Event
	if err := ReadFile(journal.Path(), func(event Event) error { got = event; return nil }); err != nil {
		t.Fatal(err)
	}
	if got.Version != Version || got.Level != "debug" || got.Visibility != logger.VisibilityDebug || got.WorkspaceID != "ws_test" || got.Tool != "run_command" || got.Status != "ok" || got.RunID != "run_test" || got.PID != 42 {
		t.Fatalf("event = %#v", got)
	}
	data, err := os.ReadFile(journal.Path())
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	if strings.Contains(text, "mcp_supersecret") || strings.Contains(text, `"api_key":"secret"`) || !strings.Contains(text, "<redacted>") {
		t.Fatalf("journal did not sanitize secrets: %s", text)
	}
}

func TestJournalRotatesOldestFirst(t *testing.T) {
	journal, err := NewJournal(t.TempDir(), Options{MaxBytes: 500, MaxFiles: 3})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 8; i++ {
		if err := journal.WriteEvent(logger.Event{Time: time.Now(), Level: logger.Info, Kind: logger.KindInfo, Name: "test.event", Component: "TEST", Message: strings.Repeat("x", 80)}); err != nil {
			t.Fatal(err)
		}
	}
	files := journal.FilesOldestFirst()
	if len(files) != 3 {
		t.Fatalf("files = %#v", files)
	}
	if !strings.HasSuffix(files[0], "runtime.jsonl.2") || !strings.HasSuffix(files[1], "runtime.jsonl.1") || !strings.HasSuffix(files[2], "runtime.jsonl") {
		t.Fatalf("unexpected order: %#v", files)
	}
}

func TestJournalClearRemovesCurrentAndRotatedFiles(t *testing.T) {
	journal, err := NewJournal(t.TempDir(), Options{MaxBytes: 300, MaxFiles: 3})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 8; i++ {
		if err := journal.Append(Event{Time: time.Now().UTC(), Level: "info", Name: "clear.test", Message: strings.Repeat("x", 100)}); err != nil {
			t.Fatal(err)
		}
	}
	if len(journal.FilesOldestFirst()) < 2 {
		t.Fatal("test did not create rotated journal files")
	}
	if err := journal.Clear(); err != nil {
		t.Fatal(err)
	}
	if files := journal.FilesOldestFirst(); len(files) != 0 {
		t.Fatalf("journal files remain: %#v", files)
	}
	if _, err := os.Stat(journal.Path()); !os.IsNotExist(err) {
		t.Fatalf("current journal still exists: %v", err)
	}
}

func TestJournalQueryBeforePagesAcrossRotationAndExpiresMissingCursor(t *testing.T) {
	journal, err := NewJournal(t.TempDir(), Options{MaxBytes: 420, MaxFiles: 20})
	if err != nil {
		t.Fatal(err)
	}
	base := time.Now().UTC()
	for index := 1; index <= 12; index++ {
		if err := journal.Append(Event{
			Sequence: uint64(index), Time: base.Add(time.Duration(index) * time.Second),
			RunID: "run_page", Level: "info", Name: "page.test", Message: strings.Repeat("x", 60),
		}); err != nil {
			t.Fatal(err)
		}
	}
	if len(journal.FilesOldestFirst()) < 2 {
		t.Fatal("test did not rotate journal")
	}

	query := Query{RunID: "run_page"}
	first, err := journal.QueryBefore(query, logger.VisibilityDefault, nil, 5)
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Events) != 5 || first.Events[0].Sequence != 8 || first.Events[4].Sequence != 12 || !first.HasMore {
		t.Fatalf("first=%#v", first)
	}
	cursor := &Cursor{RunID: first.Events[0].RunID, Sequence: first.Events[0].Sequence}
	second, err := journal.QueryBefore(query, logger.VisibilityDefault, cursor, 5)
	if err != nil {
		t.Fatal(err)
	}
	if len(second.Events) != 5 || second.Events[0].Sequence != 3 || second.Events[4].Sequence != 7 || !second.HasMore {
		t.Fatalf("second=%#v", second)
	}
	cursor = &Cursor{RunID: second.Events[0].RunID, Sequence: second.Events[0].Sequence}
	third, err := journal.QueryBefore(query, logger.VisibilityDefault, cursor, 5)
	if err != nil {
		t.Fatal(err)
	}
	if len(third.Events) != 2 || third.Events[0].Sequence != 1 || third.Events[1].Sequence != 2 || third.HasMore {
		t.Fatalf("third=%#v", third)
	}

	if _, err := journal.QueryBefore(query, logger.VisibilityDefault, &Cursor{RunID: "run_page", Sequence: 999}, 5); !errors.Is(err, ErrCursorExpired) {
		t.Fatalf("missing cursor err=%v", err)
	}
}

func TestNilJournalOperationsAreSafe(t *testing.T) {
	var journal *Journal
	if journal.Path() != "" {
		t.Fatalf("nil path=%q", journal.Path())
	}
	if err := journal.WriteEvent(logger.Event{}); err != nil {
		t.Fatal(err)
	}
	if err := journal.Append(Event{}); err != nil {
		t.Fatal(err)
	}
	if err := journal.Clear(); err != nil {
		t.Fatal(err)
	}
}
