package application

import (
	"encoding/json"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/activity"
)

func TestActivityViewCancellationEligibilityRequiresLiveOwnedCall(t *testing.T) {
	stream := activity.NewStream()
	stream.Publish(activity.Event{Kind: "tool_call", Phase: "start", CallID: "call_live", Tool: "run_command", Status: "running", WorkspaceID: "ws_one"})
	live := true
	dispatcher := NewDispatcher()
	if err := BindRemoteOperatorOperations(dispatcher, RemoteOperatorServices{
		Activity: stream,
		ActiveToolCall: func(workspaceID, callID string) bool {
			return live && workspaceID == "ws_one" && callID == "call_live"
		},
	}); err != nil {
		t.Fatal(err)
	}
	readEligible := func() bool {
		t.Helper()
		result, err := dispatcher.Dispatch(t.Context(), DispatchRequest{
			Operation: capability.ActivityView,
			Input: json.RawMessage(`{"workspace_id":"ws_one","call_id":"call_live"}`),
		})
		if err != nil {
			t.Fatal(err)
		}
		data, err := json.Marshal(result.Value)
		if err != nil {
			t.Fatal(err)
		}
		var detail struct { CancelEligible bool `json:"cancel_eligible"` }
		if err := json.Unmarshal(data, &detail); err != nil {
			t.Fatal(err)
		}
		return detail.CancelEligible
	}
	if !readEligible() {
		t.Fatal("live call was not cancellable")
	}
	live = false
	if readEligible() {
		t.Fatal("stale running activity was cancellable")
	}
	live = true
	stream.Publish(activity.Event{Kind: "tool_call", Phase: "finish", CallID: "call_live", Tool: "run_command", Status: "ok", WorkspaceID: "ws_one"})
	if readEligible() {
		t.Fatal("finished call was cancellable")
	}
}