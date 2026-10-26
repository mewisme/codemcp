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
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/runtime/activity"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	runtimeevent "go.mewis.me/codemcp/internal/runtime/event"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestDesktopActivityAuthenticatedReadRejectsForeignAndInvalidInputs(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	manager := workspace.NewManager(filepath.Join(root, "workspaces.json"))
	owned, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	foreign, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	stream := activity.NewStream()
	stream.Publish(activity.Event{Kind: string(activity.EventToolCall), Phase: "start", WorkspaceID: owned.ID, CallID: "call_owned", Tool: "project_context"})
	stream.Publish(activity.Event{Kind: string(activity.EventToolCall), Phase: "start", WorkspaceID: foreign.ID, CallID: "call_foreign", Tool: "project_context"})
	dispatcher := application.NewDispatcher()
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{Activity: stream}); err != nil {
		t.Fatal(err)
	}
	spec, ok := capability.Lookup(capability.ActivityView)
	if !ok || !dispatcher.Bound(capability.ActivityView) || spec.Authorization != capability.AuthorizationOperator {
		t.Fatal("activity.view lacks canonical Go Desktop operator owner")
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher, Streams: StreamSources{Activity: stream}})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	control, binding, credential := openControlSession(t, endpointByKind(t, server.Discovery(), EndpointUnixSocket), registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	if socket, ok := control.(net.Conn); ok {
		_ = socket.SetDeadline(time.Now().Add(8 * time.Second))
	}
	sequence := 0
	call := func(name string, payload any) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		id := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
			RequestID: id, Name: name, Payload: mustJSON(t, payload),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		reply, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if reply.Envelope.Kind != desktopprotocol.KindResponse || reply.Envelope.RequestID != id ||
			reply.Envelope.RunID != binding.RunID || reply.Envelope.TargetID != binding.TargetID ||
			reply.Envelope.SessionID != binding.SessionID {
			t.Fatalf("unauthenticated response binding: %+v", reply.Envelope)
		}
		return reply.Envelope
	}
	ownedReply := call(string(capability.ActivityView), InvokePayload{Input: mustJSON(t, map[string]string{"call_id": "call_owned", "workspace_id": owned.ID})})
	if ownedReply.Error != nil {
		t.Fatalf("owned activity read: %+v", ownedReply.Error)
	}
	var ownedDetail activity.ToolCallDetail
	if err := json.Unmarshal(ownedReply.Payload, &ownedDetail); err != nil || ownedDetail.Event.CallID != "call_owned" {
		t.Fatalf("typed activity detail=%+v err=%v", ownedDetail, err)
	}
	for _, tc := range []struct {
		name  string
		input string
		code  desktopprotocol.ErrorCode
	}{
		{"missing call", `{"call_id":""}`, desktopprotocol.ErrorInvalidArgument},
		{"unknown call", `{"call_id":"call_not_found","workspace_id":"` + owned.ID + `"}`, desktopprotocol.ErrorNotFound},
		{"foreign workspace", `{"call_id":"call_owned","workspace_id":"` + foreign.ID + `"}`, desktopprotocol.ErrorNotFound},
		{"unknown field", `{"call_id":"call_owned","extraneous":true}`, desktopprotocol.ErrorInvalidArgument},
		{"wrong shape", `{"call_id":12}`, desktopprotocol.ErrorInvalidArgument},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reply := call(string(capability.ActivityView), InvokePayload{Input: json.RawMessage(tc.input)})
			if reply.Error == nil || reply.Error.Code != tc.code {
				t.Fatalf("invalid read accepted: %+v", reply)
			}
		})
	}
	for _, id := range []capability.ID{capability.LogsRead, capability.LogsFollow, capability.LogsPath} {
		spec, ok := capability.Lookup(id)
		if !ok || spec.Authorization != capability.AuthorizationOperator {
			t.Fatalf("%s lacks operator capability declaration", id)
		}
	}
	pathReply := call(string(capability.LogsPath), InvokePayload{Input: mustJSON(t, struct{}{})})
	if pathReply.Error != nil {
		t.Fatalf("logs.path rejected authenticated read: %+v", pathReply.Error)
	}
	var info application.LogsInfo
	if err := json.Unmarshal(pathReply.Payload, &info); err != nil || info.Path == "" {
		t.Fatalf("logs.path typed result=%+v err=%v", info, err)
	}
	if credential == "" {
		t.Fatal("missing authenticated session credential")
	}
}

func TestDesktopActivityStreamScopesSnapshotAndResumesWithoutForeignEvents(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	stream := activity.NewStream()
	stream.Publish(activity.Event{Kind: string(activity.EventBackground), WorkspaceID: "ws_owned", Message: "owned first"})
	stream.Publish(activity.Event{Kind: string(activity.EventBackground), WorkspaceID: "ws_foreign", Message: "foreign"})
	stream.Publish(activity.Event{Kind: string(activity.EventBackground), WorkspaceID: "ws_owned", Message: "owned second"})
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Streams: StreamSources{Activity: stream}})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, credential := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	channel := attachChannel(t, endpoint, binding, credential, desktopprotocol.ChannelStream)
	defer channel.Close()
	subscribe := func(cursor uint64, expectedKind desktopprotocol.MessageKind) EventBatchPayload {
		t.Helper()
		if socket, ok := channel.(net.Conn); ok {
			_ = socket.SetReadDeadline(time.Now().Add(3 * time.Second))
		}
		name := desktopprotocol.SubscriptionID(fmt.Sprintf("sub_%016x", cursor+1))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindSubscribe, Channel: desktopprotocol.ChannelStream,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
			SubscriptionID: name, Name: StreamActivity,
			Payload: mustJSON(t, SubscribePayload{Cursor: cursor, WorkspaceID: "ws_owned", SnapshotLimit: 10}),
		}
		if err := writeWireFrame(channel, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(channel)
		if err != nil {
			t.Fatal(err)
		}
		if frame.Envelope.Kind != expectedKind || frame.Envelope.SessionID != binding.SessionID ||
			frame.Envelope.RuntimeID != binding.RuntimeID || frame.Envelope.RunID != binding.RunID ||
			frame.Envelope.TargetID != binding.TargetID || frame.Envelope.SubscriptionID != name ||
			frame.Envelope.Name != StreamActivity {
			t.Fatalf("stream response missing binding: %+v", frame.Envelope)
		}
		var result EventBatchPayload
		if err := json.Unmarshal(frame.Envelope.Payload, &result); err != nil {
			t.Fatal(err)
		}
		for _, raw := range result.Events {
			var event activity.Event
			if err := json.Unmarshal(raw, &event); err != nil {
				t.Fatal(err)
			}
			if event.WorkspaceID != "ws_owned" {
				t.Fatalf("foreign workspace event leaked: %+v", event)
			}
		}
		return result
	}
	first := subscribe(0, desktopprotocol.KindEventBatch)
	if !first.Snapshot || len(first.Events) != 2 || first.LatestSequence != 3 {
		t.Fatalf("scoped snapshot: %+v", first)
	}
	replayed := subscribe(1, desktopprotocol.KindEventBatch)
	if replayed.Snapshot || len(replayed.Events) != 1 || replayed.LastSequence != 3 {
		t.Fatalf("scoped cursor replay: %+v", replayed)
	}
	stream.Publish(activity.Event{Kind: string(activity.EventBackground), WorkspaceID: "ws_foreign", Message: "new foreign"})
	empty := subscribe(3, desktopprotocol.KindEventBatch)
	if empty.Snapshot || len(empty.Events) != 0 || empty.LatestSequence != 4 {
		t.Fatalf("foreign-only cursor replay should remain empty: %+v", empty)
	}
}

func TestDesktopLogsAuthenticatedCursorBindsFiltersAndRun(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	manager := workspace.NewManager(workspace.DefaultStorePath())
	owned, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	foreign, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	registry := testRegistry(t)
	binding := registry.RuntimeBinding()
	journal, err := runtimeevent.NewJournal(root, runtimeevent.Options{})
	if err != nil {
		t.Fatal(err)
	}
	for _, event := range []runtimeevent.Event{
		{Sequence: 1, Time: time.Now().UTC().Add(-time.Minute), RunID: string(binding.RunID), WorkspaceID: owned.ID, Level: "info", Kind: "info", Name: "first", Message: "owned"},
		{Sequence: 2, Time: time.Now().UTC().Add(-time.Second), RunID: string(binding.RunID), WorkspaceID: owned.ID, Level: "info", Kind: "info", Name: "second", Message: "owned"},
		{Sequence: 3, Time: time.Now().UTC(), RunID: string(binding.RunID), WorkspaceID: foreign.ID, Level: "info", Kind: "info", Name: "foreign", Message: "foreign"},
		{Sequence: 1, Time: time.Now().UTC(), RunID: "run_ffffffffffffffff", WorkspaceID: owned.ID, Level: "info", Kind: "info", Name: "foreign.run", Message: "other run"},
	} {
		if err := journal.Append(event); err != nil {
			t.Fatal(err)
		}
	}
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Streams: StreamSources{Journal: journal}})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	control, session, _ := openControlSession(t, endpointByKind(t, server.Discovery(), EndpointUnixSocket), binding, issueServerBootstrap(t, server))
	defer control.Close()
	if socket, ok := control.(net.Conn); ok {
		_ = socket.SetDeadline(time.Now().Add(8 * time.Second))
	}
	sequence := 0
	call := func(input any) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		id := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version: session.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: session.RuntimeID, RunID: session.RunID, TargetID: session.TargetID, SessionID: session.SessionID,
			RequestID: id, Name: LogsQueryRequestName, Payload: mustJSON(t, input),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if frame.Envelope.Kind != desktopprotocol.KindResponse || frame.Envelope.RequestID != id || frame.Envelope.RunID != session.RunID || frame.Envelope.SessionID != session.SessionID {
			t.Fatalf("unbound logs response: %+v", frame.Envelope)
		}
		return frame.Envelope
	}
	initial := call(LogsQueryRequest{Workspace: owned.ID, Limit: 1})
	if initial.Error != nil {
		t.Fatalf("logs read: %+v", initial.Error)
	}
	var page LogsQueryResult
	if err := json.Unmarshal(initial.Payload, &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Events) != 1 || page.Events[0].WorkspaceID != owned.ID || page.Events[0].RunID != string(session.RunID) || page.NextCursor == "" {
		t.Fatalf("unscoped or unpaged result: %+v", page)
	}
	second := call(LogsQueryRequest{Workspace: owned.ID, Limit: 1, Cursor: page.NextCursor})
	if second.Error != nil {
		t.Fatalf("cursor replay: %+v", second.Error)
	}
	var next LogsQueryResult
	if err := json.Unmarshal(second.Payload, &next); err != nil {
		t.Fatal(err)
	}
	if len(next.Events) != 1 || next.Events[0].Sequence == page.Events[0].Sequence {
		t.Fatalf("cursor replay duplicated record: %+v", next)
	}
	for _, tc := range []struct {
		name    string
		request LogsQueryRequest
		code    desktopprotocol.ErrorCode
	}{
		{"cross workspace cursor", LogsQueryRequest{Workspace: foreign.ID, Cursor: page.NextCursor}, desktopprotocol.ErrorInvalidArgument},
		{"filter changed", LogsQueryRequest{Workspace: owned.ID, Level: "error", Cursor: page.NextCursor}, desktopprotocol.ErrorInvalidArgument},
		{"invalid cursor", LogsQueryRequest{Cursor: "not-a-cursor"}, desktopprotocol.ErrorInvalidArgument},
		{"invalid limit", LogsQueryRequest{Limit: -1}, desktopprotocol.ErrorInvalidArgument},
		{"invalid level", LogsQueryRequest{Level: "trace"}, desktopprotocol.ErrorInvalidArgument},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reply := call(tc.request)
			if reply.Error == nil || reply.Error.Code != tc.code {
				t.Fatalf("invalid log query accepted: %+v", reply)
			}
		})
	}
}
