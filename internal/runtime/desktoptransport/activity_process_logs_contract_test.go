//go:build linux

package desktoptransport

import (
	"encoding/json"
	"fmt"
	"net"
	"path/filepath"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/activity"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	runtimeevent "go.mewis.me/codemcp/internal/runtime/event"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestAuthenticatedDesktopActivityProcessAndLogsOwners(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	workspaces := workspace.NewManager(filepath.Join(root, "workspaces.json"))
	first, err := workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	second, err := workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	processes := shellruntime.NewProcessManager(workspaces, shellruntime.NewManager(workspaces, filepath.Join(root, "shell-state")))
	activityStream := activity.NewStream()
	activityStream.Publish(activity.Event{Kind: string(activity.EventToolCall), Phase: "start", CallID: "call_activity_fixture", Tool: "run_command", WorkspaceID: first.ID, Raw: map[string]any{"arguments": map[string]any{"command": "fixture"}}})
	journal, err := runtimeevent.NewJournal(root, runtimeevent.Options{})
	if err != nil {
		t.Fatal(err)
	}
	registry := testRegistry(t)
	if err := journal.Append(runtimeevent.Event{Sequence: 1, Time: time.Now().UTC(), RunID: string(registry.RuntimeBinding().RunID), Level: "info", Kind: "info", Name: "desktop.fixture", Message: "isolated activity log"}); err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{Activity: activityStream, Processes: processes}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{capability.ActivityView, capability.ProcessList, capability.ProcessView, capability.ProcessClear, capability.LogsPath, capability.LogsClear} {
		spec, exists := capability.Lookup(id)
		contract, available := spec.Surface(capability.SurfaceDesktop)
		if !exists || !available || contract.State == capability.SurfaceExempt || !dispatcher.Bound(id) || spec.Authorization != capability.AuthorizationOperator {
			t.Fatalf("%s missing Go Desktop operator authority", id)
		}
	}
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher, Streams: StreamSources{Activity: activityStream, Journal: journal}})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, credential := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	if conn, ok := control.(net.Conn); ok {
		_ = conn.SetDeadline(time.Now().Add(8 * time.Second))
	}
	sequence := 0
	call := func(id capability.ID, input any, confirmed bool) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl, RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID, RequestID: requestID, Name: string(id), Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: confirmed})}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		response, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if response.Envelope.Kind != desktopprotocol.KindResponse || response.Envelope.RequestID != requestID || response.Envelope.SessionID != binding.SessionID {
			t.Fatalf("%s reply is not bound to authenticated control: %+v", id, response.Envelope)
		}
		return response.Envelope
	}
	success := func(id capability.ID, input any, confirmed bool, target any) {
		t.Helper()
		response := call(id, input, confirmed)
		if response.Error != nil {
			t.Fatalf("%s rejected: %+v", id, response.Error)
		}
		if err := json.Unmarshal(response.Payload, target); err != nil {
			t.Fatalf("%s typed response: %v", id, err)
		}
	}
	var detail activity.ToolCallDetail
	success(capability.ActivityView, map[string]any{"call_id": "call_activity_fixture", "workspace_id": first.ID}, false, &detail)
	if detail.Event.CallID != "call_activity_fixture" {
		t.Fatalf("activity detail: %+v", detail)
	}
	for _, input := range []any{map[string]any{"call_id": ""}, map[string]any{"call_id": "call_missing"}} {
		if response := call(capability.ActivityView, input, false); response.Error == nil {
			t.Fatalf("activity view accepted invalid id: %+v", response)
		}
	}
	var list []shellruntime.ProcessInfo
	success(capability.ProcessList, map[string]any{"workspace_id": first.ID}, false, &list)
	if len(list) != 0 {
		t.Fatalf("unexpected process fixtures: %+v", list)
	}
	success(capability.ProcessList, map[string]any{"workspace_id": second.ID}, false, &list)
	if len(list) != 0 {
		t.Fatalf("cross workspace process leak: %+v", list)
	}
	for _, id := range []capability.ID{capability.ProcessView, capability.ProcessClear} {
		response := call(id, map[string]any{"workspace_id": first.ID, "id": "unknown-process"}, true)
		if response.Error == nil {
			t.Fatalf("%s accepted unowned process: %+v", id, response)
		}
	}
	var info application.LogsInfo
	success(capability.LogsPath, map[string]any{}, false, &info)
	if info.Path == "" {
		t.Fatalf("missing owner log path: %+v", info)
	}
	if response := call(capability.LogsClear, map[string]any{}, false); response.Error == nil {
		t.Fatalf("logs.clear bypassed confirmation: %+v", response)
	}
	if response := call(capability.ProcessClear, map[string]any{"workspace_id": first.ID, "id": "unknown-process"}, false); response.Error == nil {
		t.Fatalf("process.clear bypassed confirmation: %+v", response)
	}
	stream := attachChannel(t, endpoint, binding, credential, desktopprotocol.ChannelStream)
	defer stream.Close()
	if conn, ok := stream.(net.Conn); ok {
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	}
	subscriptionID := desktopprotocol.SubscriptionID("sub_abcdef0123456789")
	if err := writeWireFrame(stream, wireFrame{Envelope: desktopprotocol.Envelope{Version: binding.Version, Kind: desktopprotocol.KindSubscribe, Channel: desktopprotocol.ChannelStream, RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID, SubscriptionID: subscriptionID, Name: StreamActivity, Payload: mustJSON(t, SubscribePayload{SnapshotLimit: 2})}}); err != nil {
		t.Fatal(err)
	}
	frame, err := readWireFrame(stream)
	if err != nil {
		t.Fatal(err)
	}
	var batch EventBatchPayload
	if err := json.Unmarshal(frame.Envelope.Payload, &batch); err != nil {
		t.Fatal(err)
	}
	if frame.Envelope.Kind != desktopprotocol.KindEventBatch || !batch.Snapshot || len(batch.Events) != 1 {
		t.Fatalf("activity snapshot invalid: %+v %+v", frame.Envelope, batch)
	}
	activityStream.Publish(activity.Event{Kind: string(activity.EventBackground), Message: "live activity fixture"})
	frame, err = readWireFrame(stream)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(frame.Envelope.Payload, &batch); err != nil {
		t.Fatal(err)
	}
	if batch.LastSequence != 2 || len(batch.Events) != 1 {
		t.Fatalf("activity live delta invalid: %+v", batch)
	}
	logPayload := mustJSON(t, LogsQueryRequest{Limit: 5})
	sequence++
	logRequestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
	if err := writeWireFrame(control, wireFrame{Envelope: desktopprotocol.Envelope{Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl, RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID, RequestID: logRequestID, Name: LogsQueryRequestName, Payload: logPayload}}); err != nil {
		t.Fatal(err)
	}
	logFrame, err := readWireFrame(control)
	if err != nil {
		t.Fatal(err)
	}
	var logs LogsQueryResult
	if logFrame.Envelope.Error != nil {
		t.Fatalf("logs query error: %+v", logFrame.Envelope.Error)
	}
	if err := json.Unmarshal(logFrame.Envelope.Payload, &logs); err != nil {
		t.Fatal(err)
	}
	if len(logs.Events) != 1 || logs.Events[0].Message != "isolated activity log" {
		t.Fatalf("wrong isolated Go logs: %+v", logs)
	}
}
