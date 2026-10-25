package tools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
)

func TestUniversalReasoningSessionIsolationAndRedaction(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	primary := WithMCPSessionID(context.Background(), "primary-reasoning-session")
	other := WithMCPSessionID(context.Background(), "other-reasoning-session")
	const text = "SENSITIVE-INTERMEDIATE-RESPONSE"
	result, err := runtime.Call(primary, AgentReasoningToolName, map[string]any{"content": text})
	if err != nil || result.IsError {
		t.Fatalf("primary append: %+v %v", result, err)
	}
	encoded, _ := json.Marshal(result)
	if strings.Contains(string(encoded), text) {
		t.Fatal("tool result leaked intermediate content")
	}
	if meta := observableToolArguments(AgentReasoningToolName, map[string]any{"content": text}); meta["content_redacted"] != true || strings.Contains(serializeReasoningTest(meta), text) {
		t.Fatalf("activity arguments leaked: %v", meta)
	}
	if raw := callRaw(primary, "mcp", AgentReasoningToolName, map[string]any{"content": text}); strings.Contains(serializeReasoningTest(raw), text) {
		t.Fatalf("activity envelope leaked intermediate content: %+v", raw)
	}

	result, err = runtime.Call(primary, AgentReasoningReadToolName, map[string]any{})
	if err != nil || result.IsError {
		t.Fatalf("self read: %+v %v", result, err)
	}
	if strings.Contains(serializeReasoningTest(observedResult(AgentReasoningReadToolName, result)), text) {
		t.Fatal("reasoning read result leaked into shared Activity")
	}
	page, ok := result.StructuredContent.(SessionReasoningPage)
	if !ok || len(page.Entries) != 1 || page.Entries[0].Content != text || page.Entries[0].Scope != "session" || page.LatestSequence != 1 {
		t.Fatalf("self page: %+v", result.StructuredContent)
	}
	result, err = runtime.Call(other, AgentReasoningReadToolName, map[string]any{})
	if err != nil || result.IsError {
		t.Fatalf("other read: %+v %v", result, err)
	}
	isolated, ok := result.StructuredContent.(SessionReasoningPage)
	if !ok || len(isolated.Entries) != 0 {
		t.Fatalf("cross-session leak: %+v", result.StructuredContent)
	}
	result, err = runtime.Call(primary, AgentReasoningReadToolName, map[string]any{"after_sequence": int64(1)})
	if err != nil || result.IsError {
		t.Fatalf("cursor read: %+v %v", result, err)
	}
	if page := result.StructuredContent.(SessionReasoningPage); len(page.Entries) != 0 || page.LatestSequence != 1 {
		t.Fatalf("cursor page: %+v", page)
	}
	result, err = runtime.Call(context.Background(), AgentReasoningToolName, map[string]any{"content": "no identity"})
	if err != nil || !result.IsError {
		t.Fatalf("untrusted append accepted: %+v %v", result, err)
	}
	result, err = runtime.Call(primary, AgentReasoningToolName, map[string]any{"content": strings.Repeat("z", managedagent.MaxReasoningContentBytes+1)})
	if err != nil || !result.IsError {
		t.Fatalf("oversized append accepted: %+v %v", result, err)
	}
}

func serializeReasoningTest(value any) string {
	encoded, _ := json.Marshal(value)
	return string(encoded)
}

func TestSessionReasoningFirstReadWaitsForFirstResponse(t *testing.T) {
	store := NewSessionReasoningStore()
	ready := make(chan SessionReasoningPage, 1)
	go func() {
		page, _ := store.read(context.Background(), "first-read-session", 0, time.Second)
		ready <- page
	}()
	// A first incremental read should wait, rather than returning an empty page immediately.
	select {
	case <-ready:
		t.Fatal("first read returned before any new response")
	case <-time.After(20 * time.Millisecond):
	}
	if _, err := store.append("first-read-session", "first response"); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-ready:
		if got.Scope != "session" || len(got.Entries) != 1 || got.Entries[0].Content != "first response" {
			t.Fatalf("unexpected first page: %+v", got)
		}
	case <-time.After(time.Second):
		t.Fatal("first read never received the response")
	}
}

func TestSessionReasoningBoundedAndLongPolling(t *testing.T) {
	store := NewSessionReasoningStore()
	const key = "trusted-opaque-session-digest"
	for i := 0; i < managedagent.MaxReasoningEntries+2; i++ {
		if _, err := store.append(key, "milestone"); err != nil {
			t.Fatal(err)
		}
	}
	page, err := store.read(context.Background(), key, 0, 0)
	if err != nil || len(page.Entries) != managedagent.MaxReasoningEntries || page.HistoryComplete || page.OldestSequence != 3 {
		t.Fatalf("retention: %+v %v", page, err)
	}
	response := make(chan SessionReasoningPage, 1)
	go func() {
		value, _ := store.read(context.Background(), key, page.LatestSequence, time.Second)
		response <- value
	}()
	if _, err := store.append(key, "new milestone"); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-response:
		if len(got.Entries) != 1 || got.Entries[0].Content != "new milestone" {
			t.Fatalf("poll: %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("poll did not wake")
	}
}

func TestReasoningToolCallsAreInterleavedWithResponses(t *testing.T) {
	store := NewSessionReasoningStore()
	const session = "caller-bound-session-digest"
	if _, err := store.append(session, "Before calling tool"); err != nil {
		t.Fatal(err)
	}
	store.appendToolCall(session, "project_context", "call_test123", "ws_test")
	if _, err := store.append(session, "After tool call"); err != nil {
		t.Fatal(err)
	}
	page, err := store.read(context.Background(), session, 0, 0)
	if err != nil || len(page.Entries) != 3 {
		t.Fatalf("timeline: %+v, error: %v", page, err)
	}
	call := page.Entries[1]
	if call.Source != managedagent.ReasoningSourceToolCall || call.Tool != "project_context" ||
		call.CallID != "call_test123" || call.WorkspaceID != "ws_test" ||
		call.Content != "" || call.Sequence != 2 {
		t.Fatalf("tool-call entry leaked payload or changed ordering: %+v", call)
	}
}

func TestRuntimeCapturesPrimaryToolCallWithActivityCorrelation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	caller := WithMCPSessionID(context.Background(), "primary-activity-correlation")
	callID := ""
	runtime.CallObserver = func(observation CallObservation) {
		if observation.Phase == "start" && observation.Tool == AgentListToolName {
			callID = observation.CallID
		}
	}
	result, err := runtime.Call(caller, AgentListToolName, map[string]any{})
	if err != nil || result.IsError {
		t.Fatalf("tool call: %+v %v", result, err)
	}
	page, err := runtime.SessionReasoning.read(context.Background(), RuntimeStateKey(caller), 0, 0)
	if err != nil || callID == "" || len(page.Entries) != 1 {
		t.Fatalf("missing call correlation: call_id=%q, page=%+v, err=%v", callID, page, err)
	}
	entry := page.Entries[0]
	if entry.Tool != AgentListToolName || entry.Source != managedagent.ReasoningSourceToolCall ||
		entry.CallID != callID || entry.Content != "" {
		t.Fatalf("incorrect tool timeline reference: %+v", entry)
	}
}
