package agent

import (
	"context"
	"testing"
)

func TestReasoningTimelineToolCallIsMetadataOnlyAndClaimBound(t *testing.T) {
	manager, owner, id := reasoningTestAgent(t)
	credential, err := manager.IssueClaim(id)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = manager.ConsumeClaim(id, credential.Token(), "tool-timeline-claimed"); err != nil {
		t.Fatal(err)
	}
	if _, err = manager.PublishClaimedReasoning("tool-timeline-claimed", "Inspecting source"); err != nil {
		t.Fatal(err)
	}
	if !manager.ObserveClaimedToolCall("tool-timeline-claimed", "run_command", "call_abc123", "ws_test") {
		t.Fatal("managed tool-call observation rejected")
	}
	entries, err := manager.ReasoningHistory(context.Background(), owner, id, 0)
	if err != nil || len(entries) != 2 {
		t.Fatalf("history: %+v %v", entries, err)
	}
	if entries[1].Source != ReasoningSourceToolCall || entries[1].Tool != "run_command" || entries[1].CallID != "call_abc123" || entries[1].Content != "" || entries[1].Sequence != 2 {
		t.Fatalf("invalid tool event: %+v", entries[1])
	}
	if manager.ObserveClaimedToolCall("unrelated", "run_command", "call_other", "ws_test") {
		t.Fatal("unclaimed session appended to managed history")
	}
}
