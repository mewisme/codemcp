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
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestAuthenticatedDesktopProcessReadWorkspaceFence(t *testing.T) {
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
	started, err := processes.Start(t.Context(), first.ID, "printf desktop-process-fixture")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = processes.Shutdown(t.Context()) })
	dispatcher := application.NewDispatcher()
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{Processes: processes}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{capability.ProcessList, capability.ProcessView} {
		spec, ok := capability.Lookup(id)
		surface, desktop := spec.Surface(capability.SurfaceDesktop)
		if !ok || !desktop || surface.State == capability.SurfaceExempt || !dispatcher.Bound(id) || spec.Authorization != capability.AuthorizationOperator || spec.Kind != capability.KindQuery || !spec.Effects.ReadOnly || !spec.Effects.Idempotent || requiresDesktopConfirmation(spec) {
			t.Fatalf("%s lacks authenticated read-only Desktop contract: %+v", id, spec)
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
	if conn, ok := control.(net.Conn); ok {
		_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	}
	sequence := 0
	call := func(id capability.ID, input any) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: string(id),
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input)}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		response := frame.Envelope
		if response.Kind != desktopprotocol.KindResponse || response.RequestID != requestID || response.RuntimeID != binding.RuntimeID || response.RunID != binding.RunID || response.TargetID != binding.TargetID || response.SessionID != binding.SessionID {
			t.Fatalf("%s response escaped authenticated control session: %+v", id, response)
		}
		return response
	}
	read := func(id capability.ID, input any, target any) {
		t.Helper()
		response := call(id, input)
		if response.Error != nil {
			t.Fatalf("%s rejected: %+v", id, response.Error)
		}
		if err := json.Unmarshal(response.Payload, target); err != nil {
			t.Fatalf("%s response decode: %v", id, err)
		}
	}
	var owned []shellruntime.ProcessInfo
	read(capability.ProcessList, map[string]any{"workspace_id": first.ID}, &owned)
	if len(owned) != 1 || owned[0].ID != started.ID {
		t.Fatalf("owned process absent: %+v", owned)
	}
	var info shellruntime.ProcessInfo
	read(capability.ProcessView, map[string]any{"workspace_id": first.ID, "id": started.ID}, &info)
	if info.ID != started.ID || info.PID != started.PID {
		t.Fatalf("owned process detail mismatch: %+v", info)
	}
	var foreign []shellruntime.ProcessInfo
	read(capability.ProcessList, map[string]any{"workspace_id": second.ID}, &foreign)
	if len(foreign) != 0 {
		t.Fatalf("foreign workspace disclosed process: %+v", foreign)
	}
	for _, tc := range []struct {
		name  string
		id    capability.ID
		input map[string]any
	}{
		{"foreign process view", capability.ProcessView, map[string]any{"workspace_id": second.ID, "id": started.ID}},
		{"missing workspace list", capability.ProcessList, map[string]any{}},
		{"missing workspace view", capability.ProcessView, map[string]any{"id": started.ID}},
		{"missing id", capability.ProcessView, map[string]any{"workspace_id": first.ID}},
		{"unknown workspace list", capability.ProcessList, map[string]any{"workspace_id": "ws_not_registered"}},
		{"unknown process", capability.ProcessView, map[string]any{"workspace_id": first.ID, "id": "process_unknown"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if response := call(tc.id, tc.input); response.Error == nil {
				t.Fatalf("%s accepted invalid scoped read: %+v", tc.id, response)
			}
		})
	}
	var unchanged []shellruntime.ProcessInfo
	read(capability.ProcessList, map[string]any{"workspace_id": first.ID}, &unchanged)
	if len(unchanged) != 1 || unchanged[0].ID != started.ID {
		t.Fatalf("denied reads changed process inventory: %+v", unchanged)
	}
}
