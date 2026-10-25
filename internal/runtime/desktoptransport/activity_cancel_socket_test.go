//go:build linux

package desktoptransport

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopActivityCancelAuthenticatedSocketFencesWorkspaceAndGeneration(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	var calls int
	dispatcher := application.NewDispatcher()
	err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{
		CancelToolCall: func(workspaceID, callID string) (application.ToolCallCancelResult, error) {
			calls++
			if workspaceID != "ws_current" || callID != "call_running" {
				return application.ToolCallCancelResult{}, errors.New("no active call")
			}
			return application.ToolCallCancelResult{CallID: callID, State: "cancelling", Accepted: true}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	control, binding, _ := openControlSession(t, endpointByKind(t, server.Discovery(), EndpointUnixSocket), registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	if socket, ok := control.(net.Conn); ok {
		_ = socket.SetDeadline(time.Now().Add(8 * time.Second))
	}
	sequence := 0
	invoke := func(input string, confirmed bool) (desktopprotocol.Envelope, error) {
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		payload, err := json.Marshal(InvokePayload{Input: json.RawMessage(input), Confirmed: confirmed})
		if err != nil {
			t.Fatal(err)
		}
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
			RequestID: requestID, Name: string(capability.ActivityCancel), Payload: payload,
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			return desktopprotocol.Envelope{}, err
		}
		reply, err := readWireFrame(control)
		if err != nil {
			return desktopprotocol.Envelope{}, err
		}
		if reply.Envelope.Kind != desktopprotocol.KindResponse || reply.Envelope.RequestID != requestID ||
			reply.Envelope.RunID != binding.RunID || reply.Envelope.TargetID != binding.TargetID {
			t.Fatalf("response binding drift: %+v", reply.Envelope)
		}
		return reply.Envelope, nil
	}
	owned := `{"call_id":"call_running","workspace_id":"ws_current"}`
	if reply, err := invoke(owned, false); err != nil || reply.Error == nil || reply.Error.Code != desktopprotocol.ErrorInvalidArgument || calls != 0 {
		t.Fatalf("unconfirmed socket cancellation: %+v err=%v", reply, err)
	}
	if reply, err := invoke(`{"call_id":"call_running","workspace_id":"ws_foreign"}`, true); err != nil || reply.Error == nil || reply.Error.Code != desktopprotocol.ErrorNotFound {
		t.Fatalf("foreign workspace cancellation: %+v err=%v", reply, err)
	}
	if reply, err := invoke(owned, true); err != nil || reply.Error != nil {
		t.Fatalf("authenticated cancellation: %+v err=%v", reply, err)
	} else {
		var result application.ToolCallCancelResult
		if err := json.Unmarshal(reply.Payload, &result); err != nil || !result.Accepted || result.State != "cancellation_requested" || result.CallID != "call_running" {
			t.Fatalf("invalid Go cancellation result: %+v err=%v", result, err)
		}
	}
	if calls != 2 {
		t.Fatalf("Go cancel called %d times, want 2", calls)
	}
	replacement := desktopprotocol.RuntimeBinding{
		Version:   desktopprotocol.Version,
		RuntimeID: desktopprotocol.RuntimeID("inst_fedcba9876543210fedcba9876543210"),
		RunID:     desktopprotocol.RunID("run_fedcba9876543210"),
		TargetID:  desktopprotocol.TargetID("target_fedcba9876543210"),
	}
	if err := registry.ReplaceRuntime(replacement.RuntimeID, replacement.RunID, replacement.TargetID); err != nil {
		t.Fatal(err)
	}
	if reply, err := invoke(owned, true); err == nil && reply.Error == nil {
		t.Fatal("stale Desktop target generation cancelled a call")
	}
	if calls != 2 {
		t.Fatalf("stale Desktop target invoked Go cancellation: %d", calls)
	}
}
