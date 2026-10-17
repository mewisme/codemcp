//go:build linux

package desktoptransport

import (
	"encoding/json"
	"net"
	"path/filepath"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestDesktopWorkspaceReadsAuthenticatedCanonicalOwnerTransport(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	manager := workspace.NewManager(filepath.Join(root, "workspaces.json"))
	registered, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	allowed := t.TempDir()
	if _, err := manager.AddAllowDir(registered.ID, allowed); err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindWorkspaceOperations(dispatcher, application.NewWorkspaceService(manager, nil)); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{capability.WorkspaceList, capability.WorkspaceShow, capability.WorkspaceAccessList} {
		spec, ok := capability.Lookup(id)
		if !ok || spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator || !spec.Effects.ReadOnly || !dispatcher.Bound(id) {
			t.Fatalf("%s lacks canonical operator query binding: %+v", id, spec)
		}
		contract, ok := spec.Surface(capability.SurfaceDesktop)
		if !ok || contract.State == capability.SurfaceExempt {
			t.Fatalf("%s unavailable on Desktop", id)
		}
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, _ := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	requestNumber := 0
	read := func(id capability.ID, input any) desktopprotocol.Envelope {
		t.Helper()
		requestNumber++
		requestID := desktopprotocol.RequestID("req_" + []string{"1111111111111111", "2222222222222222", "3333333333333333", "4444444444444444", "5555555555555555", "6666666666666666", "7777777777777777", "8888888888888888", "9999999999999999"}[requestNumber-1])
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
			RequestID: requestID, Name: string(id), Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input)}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		if conn, ok := control.(net.Conn); ok {
			_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		}
		response, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if response.Envelope.RequestID != requestID || response.Envelope.Kind != desktopprotocol.KindResponse {
			t.Fatalf("unexpected response: %+v", response.Envelope)
		}
		return response.Envelope
	}
	list := read(capability.WorkspaceList, map[string]any{})
	if list.Error != nil {
		t.Fatalf("workspace.list: %+v", list.Error)
	}
	var workspaces []application.WorkspaceView
	if err := json.Unmarshal(list.Payload, &workspaces); err != nil || len(workspaces) != 1 || workspaces[0].ID != registered.ID || workspaces[0].Path != registered.Path {
		t.Fatalf("workspace.list canonical result=%+v err=%v", workspaces, err)
	}
	show := read(capability.WorkspaceShow, map[string]string{"ID": registered.ID})
	if show.Error != nil {
		t.Fatalf("workspace.show: %+v", show.Error)
	}
	var detail application.WorkspaceView
	if err := json.Unmarshal(show.Payload, &detail); err != nil || detail.ID != registered.ID || detail.Path != registered.Path {
		t.Fatalf("workspace.show canonical result=%+v err=%v", detail, err)
	}
	access := read(capability.WorkspaceAccessList, map[string]string{"ID": registered.ID})
	if access.Error != nil {
		t.Fatalf("workspace.access.list: %+v", access.Error)
	}
	var roots []string
	if err := json.Unmarshal(access.Payload, &roots); err != nil || len(roots) != 1 || roots[0] != allowed {
		t.Fatalf("workspace.access.list canonical result=%v err=%v", roots, err)
	}
	for _, tc := range []struct {
		name  string
		op    capability.ID
		input any
		code  desktopprotocol.ErrorCode
	}{
		{"missing workspace", capability.WorkspaceShow, map[string]string{"ID": "ws_missing"}, desktopprotocol.ErrorNotFound},
		{"missing workspace id", capability.WorkspaceShow, map[string]string{"ID": ""}, desktopprotocol.ErrorInvalidArgument},
		{"missing access workspace", capability.WorkspaceAccessList, map[string]string{"ID": "ws_missing"}, desktopprotocol.ErrorNotFound},
		{"workspace show run injection", capability.WorkspaceShow, map[string]string{"ID": registered.ID, "run_id": string(binding.RunID)}, desktopprotocol.ErrorInvalidArgument},
		{"workspace access target injection", capability.WorkspaceAccessList, map[string]string{"ID": registered.ID, "target_id": string(binding.TargetID)}, desktopprotocol.ErrorInvalidArgument},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := read(tc.op, tc.input)
			if response.Error == nil || response.Error.Code != tc.code {
				t.Fatalf("invalid scope accepted: %+v", response)
			}
		})
	}
}

func TestDesktopWorkspaceReadsRejectUnauthorizedOrStaleControlBinding(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	dispatcher := application.NewDispatcher()
	if err := application.BindWorkspaceOperations(dispatcher, application.NewWorkspaceService(workspace.NewManager(filepath.Join(root, "workspaces.json")), nil)); err != nil {
		t.Fatal(err)
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	conn, err := DialEndpoint(t.Context(), endpoint)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	unauthorized := desktopprotocol.Envelope{Version: desktopprotocol.Version, Kind: desktopprotocol.KindHello, Channel: desktopprotocol.ChannelControl, TargetID: registry.RuntimeBinding().TargetID, Payload: mustJSON(t, testHello(registry.RuntimeBinding().TargetID))}
	if err := writeWireFrame(conn, wireFrame{Auth: "invalid-bootstrap", Envelope: unauthorized}); err != nil {
		t.Fatal(err)
	}
	if network, ok := conn.(net.Conn); ok {
		_ = network.SetReadDeadline(time.Now().Add(time.Second))
	}
	if _, err := readWireFrame(conn); err == nil || registry.SessionCount() != 0 {
		t.Fatalf("unauthorized workspace operation channel accepted: err=%v sessions=%d", err, registry.SessionCount())
	}
	control, binding, _ := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	request := desktopprotocol.Envelope{
		Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
		RuntimeID: binding.RuntimeID, RunID: "run_aaaaaaaaaaaaaaaa", TargetID: binding.TargetID, SessionID: binding.SessionID,
		RequestID: "req_aaaaaaaaaaaaaaaa", Name: string(capability.WorkspaceList), Payload: mustJSON(t, InvokePayload{}),
	}
	if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
		t.Fatal(err)
	}
	if network, ok := control.(net.Conn); ok {
		_ = network.SetReadDeadline(time.Now().Add(time.Second))
	}
	if _, err := readWireFrame(control); err == nil {
		t.Fatal("stale run binding reached workspace.list")
	}
}
