package application

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/activity"
)

func TestActivityViewReturnsCanonicalRequestArgumentsAndResponse(t *testing.T) {
	stream := activity.NewStream()
	stream.Publish(activity.Event{
		Kind: string(activity.EventToolCall), Phase: "start", CallID: "call_17",
		Tool: "project_context", Status: "running", WorkspaceID: "ws_a",
		Raw: map[string]any{"arguments": map[string]any{"workspace_id": "ws_a", "token": "SECRET_REQUEST"}},
	})
	stream.Publish(activity.Event{
		Kind: string(activity.EventToolCall), Phase: "finish", CallID: "call_17",
		Tool: "project_context", Status: "ok", WorkspaceID: "ws_a",
		Raw: map[string]any{"result": map[string]any{"content": map[string]any{"output": "canonical response"}, "api_key": "SECRET_RESPONSE"}},
	})

	dispatcher := NewDispatcher()
	if err := BindRemoteOperatorOperations(dispatcher, RemoteOperatorServices{Activity: stream}); err != nil {
		t.Fatal(err)
	}
	result, err := dispatcher.Dispatch(t.Context(), DispatchRequest{
		Operation: capability.ActivityView,
		Input:     json.RawMessage(`{"call_id":"call_17","workspace_id":"ws_a"}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(result.Value)
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Request  map[string]any `json:"request"`
		Response map[string]any `json:"response"`
	}
	if err := json.Unmarshal(encoded, &got); err != nil {
		t.Fatal(err)
	}
	args, ok := got.Request["arguments"].(map[string]any)
	if !ok || args["workspace_id"] != "ws_a" || args["token"] != "<redacted>" {
		t.Fatalf("request arguments missing or unsafe: %#v", got.Request)
	}
	if got.Response["api_key"] != "<redacted>" {
		t.Fatalf("response was not redacted: %#v", got.Response)
	}
	if _, ok := got.Response["content"]; !ok {
		t.Fatalf("response content lost: %#v", got.Response)
	}
	if strings.Contains(string(encoded), "SECRET_REQUEST") || strings.Contains(string(encoded), "SECRET_RESPONSE") || strings.Contains(string(encoded), "session_hash") {
		t.Fatalf("private diagnostic information leaked: %s", encoded)
	}
	_, err = dispatcher.Dispatch(context.Background(), DispatchRequest{
		Operation: capability.ActivityView, Input: json.RawMessage(`{"call_id":"unknown","workspace_id":"ws_a"}`),
	})
	if ErrorCodeOf(err) != ErrorNotFound {
		t.Fatalf("missing call code = %s, err = %v", ErrorCodeOf(err), err)
	}
	_, err = dispatcher.Dispatch(context.Background(), DispatchRequest{
		Operation: capability.ActivityView, Input: json.RawMessage(`{"call_id":"call_17","workspace_id":"ws_foreign"}`),
	})
	if ErrorCodeOf(err) != ErrorNotFound {
		t.Fatalf("foreign workspace disclosed call: code=%s err=%v", ErrorCodeOf(err), err)
	}
	_, err = dispatcher.Dispatch(context.Background(), DispatchRequest{
		Operation: capability.ActivityView, Input: json.RawMessage(`{"call_id":"call_17"}`),
	})
	if ErrorCodeOf(err) != ErrorInvalidArgument {
		t.Fatalf("missing workspace accepted: code=%s err=%v", ErrorCodeOf(err), err)
	}
	_, err = dispatcher.Dispatch(context.Background(), DispatchRequest{
		Operation: capability.ActivityView, Input: json.RawMessage(`{"call_id":""}`),
	})
	if ErrorCodeOf(err) != ErrorInvalidArgument {
		t.Fatalf("missing id code = %s, err = %v", ErrorCodeOf(err), err)
	}
}
