//go:build linux

package desktoptransport

import (
	"encoding/json"
	"fmt"
	"net"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/logger"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	runtimeevent "go.mewis.me/codemcp/internal/runtime/event"
)

func TestDesktopLogsReadAuthenticatedCurrentRunAndBoundedProjection(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	registry := testRegistry(t)
	binding := registry.RuntimeBinding()
	journal := newDesktopLogsJournal(t, runtimeevent.Options{})
	secret := "sk-log-read-must-not-leak-123456789"
	for _, event := range []runtimeevent.Event{
		{Sequence: 1, Time: time.Now().UTC().Add(-time.Minute), RunID: string(binding.RunID), Level: "info", Kind: "info", Name: "owned", Message: "\x1b[31mtoken=" + secret + "\x1b[0m", Fields: []runtimeevent.Field{{Key: "private", Value: "sensitive", Visibility: logger.VisibilityDebug}}},
		{Sequence: 2, Time: time.Now().UTC(), RunID: string(binding.RunID), Level: "info", Kind: "info", Name: "owned", Message: "safe log"},
		{Sequence: 1, Time: time.Now().UTC(), RunID: "run_foreign", Level: "info", Kind: "info", Name: "foreign", Message: "foreign run"},
	} {
		if err := journal.Append(event); err != nil {
			t.Fatal(err)
		}
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{capability.LogsRead, capability.LogsPath} {
		spec, exists := capability.Lookup(id)
		if !exists || spec.Authorization != capability.AuthorizationOperator {
			t.Fatalf("operator capability missing: %s", id)
		}
	}
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher, Streams: StreamSources{Journal: journal}})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	control, session, _ := openControlSession(t, endpointByKind(t, server.Discovery(), EndpointUnixSocket), binding, issueServerBootstrap(t, server))
	defer control.Close()
	if socket, ok := control.(net.Conn); ok {
		_ = socket.SetDeadline(time.Now().Add(8 * time.Second))
	}
	seq := 0
	call := func(name string, input any) desktopprotocol.Envelope {
		t.Helper()
		seq++
		id := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", seq))
		envelope := desktopprotocol.Envelope{
			Version: session.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: session.RuntimeID, RunID: session.RunID, TargetID: session.TargetID,
			SessionID: session.SessionID, RequestID: id, Name: name, Payload: mustJSON(t, input),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: envelope}); err != nil {
			t.Fatal(err)
		}
		reply, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if reply.Envelope.Kind != desktopprotocol.KindResponse || reply.Envelope.RequestID != id ||
			reply.Envelope.RunID != session.RunID || reply.Envelope.TargetID != session.TargetID ||
			reply.Envelope.SessionID != session.SessionID {
			t.Fatalf("response not authenticated to selected runtime: %+v", reply.Envelope)
		}
		return reply.Envelope
	}
	path := call(string(capability.LogsPath), InvokePayload{Input: mustJSON(t, struct{}{})})
	if path.Error != nil {
		t.Fatalf("logs.path error: %+v", path.Error)
	}
	var info application.LogsInfo
	if err := json.Unmarshal(path.Payload, &info); err != nil || info.Path == "" {
		t.Fatalf("logs.path invalid: %+v err=%v", info, err)
	}
	reply := call(LogsReadRequestName, LogsQueryRequest{Limit: 1})
	if reply.Error != nil {
		t.Fatalf("logs.read error: %+v", reply.Error)
	}
	var page LogsQueryResult
	if err := json.Unmarshal(reply.Payload, &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Events) != 1 || page.Events[0].RunID != string(session.RunID) ||
		page.Events[0].Message != "safe log" || !page.HasMore || page.NextCursor == "" {
		t.Fatalf("logs.read projection: %+v", page)
	}
	reply = call(LogsReadRequestName, LogsQueryRequest{Limit: 1, Cursor: page.NextCursor})
	if reply.Error != nil {
		t.Fatalf("logs.read page: %+v", reply.Error)
	}
	if err := json.Unmarshal(reply.Payload, &page); err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(page)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Events) != 1 || len(encoded) > desktopprotocol.MaxPayloadBytes ||
		strings.Contains(string(encoded), secret) || strings.Contains(string(encoded), "sensitive") ||
		strings.Contains(string(encoded), "\x1b[") || page.Events[0].RunID != string(session.RunID) {
		t.Fatalf("unsafe logs.read page: %s", encoded)
	}
	for _, input := range []any{
		LogsQueryRequest{All: true},
		LogsQueryRequest{Session: "run_foreign"},
		LogsQueryRequest{Limit: -1},
		map[string]any{"unrecognized": true},
	} {
		invalid := call(LogsReadRequestName, input)
		if invalid.Error == nil || invalid.Error.Code != desktopprotocol.ErrorInvalidArgument {
			t.Fatalf("logs.read accepted unscoped/invalid input %+v: %+v", input, invalid)
		}
	}
}
