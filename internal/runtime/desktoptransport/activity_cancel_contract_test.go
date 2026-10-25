package desktoptransport

import (
	"encoding/json"
	"errors"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
)

func TestDesktopActivityCancelRequiresConfirmationAndScopedRuntimeResult(t *testing.T) {
	var invocations int
	dispatcher := application.NewDispatcher()
	err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{CancelToolCall: func(workspaceID, callID string) (application.ToolCallCancelResult, error) {
		invocations++
		if workspaceID != "ws_owned" || callID != "call_running" {
			return application.ToolCallCancelResult{}, errors.New("not active")
		}
		return application.ToolCallCancelResult{CallID: callID, State: "cancelling", Accepted: true}, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	spec, ok := capability.Lookup(capability.ActivityCancel)
	if !ok || spec.Kind != capability.KindMutation || spec.Audience != capability.AudienceOperator ||
		spec.Authorization != capability.AuthorizationOperator || spec.Confirmation.Mode != capability.ConfirmationRequired {
		t.Fatalf("unsafe activity.cancel capability: %+v", spec)
	}
	invoke := func(input string, confirmed bool) (any, error) {
		payload, err := json.Marshal(InvokePayload{Input: json.RawMessage(input), Confirmed: confirmed})
		if err != nil {
			t.Fatal(err)
		}
		return dispatchDesktopOperation(t.Context(), dispatcher, string(capability.ActivityCancel), payload)
	}
	owned := `{"call_id":"call_running","workspace_id":"ws_owned"}`
	if _, err := invoke(owned, false); application.ErrorCodeOf(err) != application.ErrorInvalidArgument || invocations != 0 {
		t.Fatalf("unconfirmed cancellation dispatched: %v", err)
	}
	for _, input := range []string{
		`{"call_id":"call_running","workspace_id":"ws_foreign"}`,
		`{"call_id":"unknown","workspace_id":"ws_owned"}`,
	} {
		if _, err := invoke(input, true); application.ErrorCodeOf(err) != application.ErrorNotFound {
			t.Fatalf("foreign/finished call exposed: %v", err)
		}
	}
	for _, input := range []string{`{"call_id":"","workspace_id":"ws_owned"}`, `{"call_id":4,"workspace_id":"ws_owned"}`, `{"call_id":"call_running","workspace_id":"ws_owned","extra":true}`} {
		if _, err := invoke(input, true); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
			t.Fatalf("invalid call accepted: %v", err)
		}
	}
	value, err := invoke(owned, true)
	if err != nil {
		t.Fatal(err)
	}
	result, ok := value.(application.ToolCallCancelResult)
	if !ok || result.CallID != "call_running" || result.State != "cancellation_requested" || !result.Accepted {
		t.Fatalf("invalid cancellation receipt: %#v", value)
	}
	if invocations != 3 {
		t.Fatalf("cancellation callbacks=%d want 3", invocations)
	}
}
