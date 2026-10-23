package desktoptransport

import (
	"encoding/json"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
)

func TestDesktopWorkspaceCodeGraphMutationsRequireNativeConfirmation(t *testing.T) {
	dispatcher := &fakeOperationDispatcher{bound: map[capability.ID]bool{
		capability.IntegrationCodeGraphWorkspaceStatus: true,
		capability.IntegrationCodeGraphWorkspaceInit:   true,
		capability.IntegrationCodeGraphWorkspaceSync:   true,
	}}
	for _, operation := range []capability.ID{
		capability.IntegrationCodeGraphWorkspaceInit,
		capability.IntegrationCodeGraphWorkspaceSync,
	} {
		input := json.RawMessage(`{"workspace_id":"ws_example"}`)
		unconfirmed, err := json.Marshal(InvokePayload{Input: input})
		if err != nil {
			t.Fatal(err)
		}
		before := dispatcher.callCount()
		if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(operation), unconfirmed); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
			t.Fatalf("%s accepted unconfirmed index mutation: %v", operation, err)
		}
		if dispatcher.callCount() != before {
			t.Fatalf("%s reached Go owner without native confirmation", operation)
		}
		confirmed, err := json.Marshal(InvokePayload{Input: input, Confirmed: true})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(operation), confirmed); err != nil {
			t.Fatalf("%s rejected an explicitly confirmed mutation: %v", operation, err)
		}
		if dispatcher.callCount() != before+1 {
			t.Fatalf("%s did not reach canonical Go owner after confirmation", operation)
		}
	}
}
