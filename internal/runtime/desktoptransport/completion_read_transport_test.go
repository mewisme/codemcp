//go:build linux

package desktoptransport

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/configformat"
	completion "go.mewis.me/codemcp/internal/history/completion"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestDesktopCompletionAuthenticatedScopedReadAndBoundedHistory(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	manager := workspace.NewManager(filepath.Join(root, "workspaces.json"))
	first, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	foreign, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	owner, err := completion.NewWorkspaceService(manager, completion.Options{SequencePath: filepath.Join(root, "completion-sequence.json")})
	if err != nil {
		t.Fatal(err)
	}
	defer owner.Close()
	for i := 0; i < 3; i++ {
		if _, _, err := owner.Accept(completion.Identity{AgentID: fmt.Sprintf("%016x", i+1), Source: "offline-test"}, completion.Input{WorkspaceID: first.ID, Status: completion.StatusCompleted, Title: fmt.Sprintf("Completion %d", i)}); err != nil {
			t.Fatal(err)
		}
	}
	other, _, err := owner.Accept(completion.Identity{AgentID: "00000000000000ff", Source: "offline-test"}, completion.Input{WorkspaceID: foreign.ID, Status: completion.StatusBlocked, Title: "Other workspace"})
	if err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{Completions: owner}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{capability.CompletionCurrent, capability.CompletionDoctor, capability.CompletionList, capability.CompletionView, capability.CompletionFeed} {
		spec, ok := capability.Lookup(id)
		if !ok || !dispatcher.Bound(id) || spec.Authorization != capability.AuthorizationOperator {
			t.Fatalf("%s lacks Go operator owner", id)
		}
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	control, binding, _ := openControlSession(t, endpointByKind(t, server.Discovery(), EndpointUnixSocket), registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	sequence := 0
	call := func(id capability.ID, input any) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl, RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID, RequestID: requestID, Name: string(id), Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input)})}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if frame.Envelope.Kind != desktopprotocol.KindResponse || frame.Envelope.RequestID != requestID || frame.Envelope.RunID != binding.RunID || frame.Envelope.TargetID != binding.TargetID || frame.Envelope.SessionID != binding.SessionID {
			t.Fatalf("unbound response: %+v", frame.Envelope)
		}
		return frame.Envelope
	}
	read := func(id capability.ID, input any, into any) {
		t.Helper()
		result := call(id, input)
		if result.Error != nil {
			t.Fatalf("%s: %+v", id, result.Error)
		}
		if err := json.Unmarshal(result.Payload, into); err != nil {
			t.Fatal(err)
		}
	}
	var current completion.Record
	read(capability.CompletionCurrent, map[string]any{"workspace_id": first.ID}, &current)
	if current.Title != "Completion 2" || current.WorkspaceID != first.ID {
		t.Fatalf("current: %+v", current)
	}
	var health completion.Health
	read(capability.CompletionDoctor, map[string]any{"workspace_id": first.ID}, &health)
	if health.Status != completion.HealthHealthy || health.WorkspaceID != first.ID || health.HotRecords != 3 {
		t.Fatalf("doctor: %+v", health)
	}
	var list []completion.Record
	read(capability.CompletionList, map[string]any{"workspace_id": first.ID, "limit": 2}, &list)
	if len(list) != 2 || list[0].WorkspaceID != first.ID || list[1].WorkspaceID != first.ID {
		t.Fatalf("bounded history: %+v", list)
	}
	var detail completion.Record
	read(capability.CompletionView, map[string]any{"workspace_id": first.ID, "id": current.ID}, &detail)
	if detail.ID != current.ID {
		t.Fatalf("detail: %+v", detail)
	}
	var feed completion.Snapshot
	read(capability.CompletionFeed, map[string]any{"workspace_id": first.ID, "limit": 1}, &feed)
	if len(feed.Records) != 1 || feed.Records[0].WorkspaceID != first.ID || feed.LatestSequence < current.Sequence {
		t.Fatalf("bounded feed: %+v", feed)
	}
	for _, input := range []struct {
		id      capability.ID
		payload any
	}{
		{capability.CompletionCurrent, map[string]any{"workspace_id": ""}},
		{capability.CompletionDoctor, map[string]any{"workspace_id": ""}},
		{capability.CompletionView, map[string]any{"workspace_id": first.ID, "id": other.ID}},
		{capability.CompletionView, map[string]any{"workspace_id": foreign.ID, "id": current.ID}},
		{capability.CompletionView, map[string]any{"workspace_id": first.ID, "id": "missing"}},
		{capability.CompletionList, map[string]any{"workspace_id": first.ID, "limit": 501}},
		{capability.CompletionFeed, map[string]any{"workspace_id": first.ID, "limit": -1}},
	} {
		response := call(input.id, input.payload)
		if response.Error == nil || len(response.Payload) != 0 {
			t.Errorf("%s leaked unauthorized data: %+v", input.id, response)
		}
	}
	read(capability.CompletionList, map[string]any{"workspace_id": foreign.ID, "limit": 3}, &list)
	if len(list) != 1 || list[0].ID != other.ID {
		t.Fatalf("foreign workspace isolation: %+v", list)
	}
}
