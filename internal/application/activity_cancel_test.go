package application

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/activity"
)

func TestActivityCancelRequiresDesktopOperatorAndExactWorkspaceCall(t *testing.T) {
	var calls int
	service := RemoteOperatorServices{CancelToolCall: func(workspaceID, callID string) (ToolCallCancelResult, error) {
		calls++
		if workspaceID != "ws_owned" || callID != "call_active" {
			return ToolCallCancelResult{}, errors.New("no active call in this workspace")
		}
		return ToolCallCancelResult{CallID: callID, State: "cancelling", Accepted: true}, nil
	}}
	dispatcher := NewDispatcher()
	if err := BindRemoteOperatorOperations(dispatcher, service); err != nil {
		t.Fatal(err)
	}
	in := func(callID, workspaceID string) json.RawMessage {
		data, err := json.Marshal(ActivityViewInput{CallID: callID, WorkspaceID: workspaceID})
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	invoke := func(ctx context.Context, input json.RawMessage) (any, error) {
		result, err := dispatcher.Dispatch(ctx, DispatchRequest{Operation: capability.ActivityCancel, Input: input})
		return result.Value, err
	}
	ctx := WithOperationInterface(t.Context(), OperationInterfaceDesktop)
	for _, test := range []struct {
		name  string
		ctx   context.Context
		input json.RawMessage
		code  ErrorCode
	}{
		{"missing call", ctx, in("", "ws_owned"), ErrorInvalidArgument},
		{"missing workspace", ctx, in("call_active", ""), ErrorInvalidArgument},
		{"unknown field", ctx, json.RawMessage(`{"call_id":"call_active","workspace_id":"ws_owned","extra":true}`), ErrorInvalidArgument},
		{"non-Desktop", t.Context(), in("call_active", "ws_owned"), ErrorUnsupported},
		{"foreign workspace", ctx, in("call_active", "ws_foreign"), ErrorNotFound},
		{"foreign call", ctx, in("call_other", "ws_owned"), ErrorNotFound},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, err := invoke(test.ctx, test.input)
			if got := ErrorCodeOf(err); got != test.code {
				t.Fatalf("code=%s want=%s err=%v", got, test.code, err)
			}
		})
	}
	if calls != 2 {
		t.Fatalf("unexpected cancellation callback calls=%d", calls)
	}
	value, err := invoke(ctx, in("call_active", "ws_owned"))
	if err != nil {
		t.Fatal(err)
	}
	result, ok := value.(ToolCallCancelResult)
	if !ok || !result.Accepted || result.CallID != "call_active" || result.State != "cancellation_requested" {
		t.Fatalf("invalid cancellation receipt: %#v", value)
	}
	if calls != 3 {
		t.Fatalf("cancellation callback count=%d", calls)
	}
}

func TestActivityViewExposesOnlyActiveWorkspaceCancellationEligibility(t *testing.T) {
	stream := activity.NewStream()
	stream.Publish(activity.Event{Kind: string(activity.EventToolCall), WorkspaceID: "ws_owned", CallID: "call_running", Phase: "start", Status: "running"})
	stream.Publish(activity.Event{Kind: string(activity.EventToolCall), WorkspaceID: "ws_owned", CallID: "call_done", Phase: "start", Status: "running"})
	stream.Publish(activity.Event{Kind: string(activity.EventToolCall), WorkspaceID: "ws_owned", CallID: "call_done", Phase: "finish", Status: "ok"})
	stream.Publish(activity.Event{Kind: string(activity.EventToolCall), WorkspaceID: "ws_other", CallID: "call_foreign", Phase: "start", Status: "running"})
	dispatcher := NewDispatcher()
	if err := BindRemoteOperatorOperations(dispatcher, RemoteOperatorServices{
		Activity: stream,
		ActiveToolCall: func(workspaceID, callID string) bool {
			return workspaceID == "ws_owned" && (callID == "call_running" || callID == "call_done")
		},
	}); err != nil {
		t.Fatal(err)
	}
	view := func(workspaceID, callID string) (map[string]any, error) {
		input, err := json.Marshal(ActivityViewInput{CallID: callID, WorkspaceID: workspaceID})
		if err != nil {
			t.Fatal(err)
		}
		result, err := dispatcher.Dispatch(t.Context(), DispatchRequest{Operation: capability.ActivityView, Input: json.RawMessage(input)})
		if err != nil {
			return nil, err
		}
		encoded, err := json.Marshal(result.Value)
		if err != nil {
			t.Fatal(err)
		}
		var decoded map[string]any
		if err := json.Unmarshal(encoded, &decoded); err != nil {
			t.Fatal(err)
		}
		return decoded, nil
	}
	for _, test := range []struct {
		callID   string
		eligible bool
	}{
		{"call_running", true},
		{"call_done", false},
	} {
		result, err := view("ws_owned", test.callID)
		if err != nil {
			t.Fatal(err)
		}
		if got, ok := result["cancel_eligible"].(bool); !ok || got != test.eligible {
			t.Fatalf("%s cancel_eligible=%v want=%t", test.callID, result["cancel_eligible"], test.eligible)
		}
	}
	if _, err := view("ws_owned", "call_foreign"); ErrorCodeOf(err) != ErrorNotFound {
		t.Fatalf("foreign call disclosed eligibility: %v", err)
	}
}

func TestActivityCancelFailsClosedWithoutOwnerOrAcceptedReceipt(t *testing.T) {
	for _, test := range []struct {
		name    string
		service RemoteOperatorServices
		code    ErrorCode
	}{
		{"missing owner", RemoteOperatorServices{}, ErrorUnavailable},
		{"rejected", RemoteOperatorServices{CancelToolCall: func(string, string) (ToolCallCancelResult, error) {
			return ToolCallCancelResult{CallID: "call_active", State: "running"}, nil
		}}, ErrorUnavailable},
		{"mismatched receipt", RemoteOperatorServices{CancelToolCall: func(string, string) (ToolCallCancelResult, error) {
			return ToolCallCancelResult{CallID: "other", State: "cancelling", Accepted: true}, nil
		}}, ErrorUnavailable},
	} {
		t.Run(test.name, func(t *testing.T) {
			dispatcher := NewDispatcher()
			if err := BindRemoteOperatorOperations(dispatcher, test.service); err != nil {
				t.Fatal(err)
			}
			_, err := dispatcher.Dispatch(WithOperationInterface(t.Context(), OperationInterfaceDesktop), DispatchRequest{Operation: capability.ActivityCancel, Input: json.RawMessage(`{"call_id":"call_active","workspace_id":"ws_owned"}`)})
			if got := ErrorCodeOf(err); got != test.code {
				t.Fatalf("code=%s want=%s err=%v", got, test.code, err)
			}
		})
	}
}
