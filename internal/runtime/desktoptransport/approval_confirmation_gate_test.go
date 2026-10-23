package desktoptransport

import (
	"encoding/json"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
)

func TestDesktopReviewerDecisionsRequireNativeConfirmation(t *testing.T) {
	dispatcher := &fakeOperationDispatcher{bound: map[capability.ID]bool{
		capability.RequestApprove: true,
		capability.RequestDeny:    true,
	}}
	for _, id := range []capability.ID{capability.RequestApprove, capability.RequestDeny} {
		payload := json.RawMessage(`{"id":"request_local"}`)
		unconfirmed, err := json.Marshal(InvokePayload{Input: payload})
		if err != nil {
			t.Fatal(err)
		}
		before := dispatcher.callCount()
		if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(id), unconfirmed); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
			t.Fatalf("%s allowed reviewer decision without native confirmation: %v", id, err)
		}
		if dispatcher.callCount() != before {
			t.Fatalf("%s invoked Go owner without native confirmation", id)
		}
		confirmed, err := json.Marshal(InvokePayload{Input: payload, Confirmed: true})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(id), confirmed); err != nil {
			t.Fatalf("%s rejected explicitly confirmed reviewer decision: %v", id, err)
		}
		if dispatcher.callCount() != before+1 {
			t.Fatalf("%s did not dispatch confirmed reviewer decision exactly once", id)
		}
	}
}
