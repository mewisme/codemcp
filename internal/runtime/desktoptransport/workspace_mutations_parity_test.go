//go:build linux

package desktoptransport

import (
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestDesktopWorkspaceMutationsAuthenticatedCanonicalOwnerRoundtrip(t *testing.T) {
	configRoot := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", configRoot)
	manager := workspace.NewManager(filepath.Join(configRoot, "workspaces.json"))
	dispatcher := application.NewDispatcher()
	if err := application.BindWorkspaceOperations(dispatcher, application.NewWorkspaceService(manager, nil)); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{
		capability.WorkspaceRegister, capability.WorkspaceRelocate,
		capability.WorkspaceAccessAdd, capability.WorkspaceAccessRemove,
		capability.WorkspaceUnregister, capability.WorkspacePurge,
	} {
		spec, found := capability.Lookup(id)
		if !found || !dispatcher.Bound(id) || spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator {
			t.Fatalf("%s lacks canonical operator mutation binding", id)
		}
		desktop, available := spec.Surface(capability.SurfaceDesktop)
		if !available || desktop.State == capability.SurfaceExempt || spec.Effects.ReadOnly {
			t.Fatalf("%s missing Desktop mutation contract: %+v", id, spec)
		}
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: configRoot, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, credential := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	if conn, ok := control.(net.Conn); ok {
		_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	}
	var sequence int
	call := func(operation capability.ID, input any, confirmed bool) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: string(operation),
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: confirmed}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if frame.Envelope.Kind != desktopprotocol.KindResponse || frame.Envelope.RequestID != requestID ||
			frame.Envelope.SessionID != binding.SessionID {
			t.Fatalf("%s returned uncorrelated response: %+v", operation, frame.Envelope)
		}
		return frame.Envelope
	}
	success := func(operation capability.ID, input any, confirmed bool, result any) {
		t.Helper()
		response := call(operation, input, confirmed)
		if response.Error != nil {
			t.Fatalf("%s: %+v", operation, response.Error)
		}
		if err := json.Unmarshal(response.Payload, result); err != nil {
			t.Fatalf("%s typed result: %v; payload=%s", operation, err, response.Payload)
		}
	}
	reject := func(operation capability.ID, input any, confirmed bool, code desktopprotocol.ErrorCode) {
		t.Helper()
		response := call(operation, input, confirmed)
		if response.Error == nil || response.Error.Code != code || len(response.Payload) != 0 {
			t.Fatalf("%s expected %s, got %+v", operation, code, response)
		}
	}

	root := t.TempDir()
	relocatedRoot := filepath.Join(t.TempDir(), "moved")
	allowed := t.TempDir()
	reject(capability.WorkspaceRegister, map[string]string{"Path": ""}, false, desktopprotocol.ErrorInvalidArgument)
	var registered application.WorkspaceView
	success(capability.WorkspaceRegister, map[string]string{"Path": root}, false, &registered)
	if registered.ID == "" || registered.Path != root || !registered.Available {
		t.Fatalf("workspace.register Go-owned result: %+v", registered)
	}
	var registeredDuplicate application.WorkspaceView
	success(capability.WorkspaceRegister, map[string]string{"Path": root}, false, &registeredDuplicate)
	if registeredDuplicate.ID != registered.ID || registeredDuplicate.Path != registered.Path {
		t.Fatalf("repeat registration did not preserve canonical identity: %+v", registeredDuplicate)
	}
	reject(capability.WorkspaceRelocate, map[string]string{"workspace_id": registered.ID, "path": filepath.Join(root, "missing")}, false, desktopprotocol.ErrorInvalidArgument)
	var added application.WorkspaceView
	success(capability.WorkspaceAccessAdd, map[string]string{"ID": registered.ID, "Path": allowed}, false, &added)
	if added.ID != registered.ID || len(added.AllowDirs) != 1 || added.AllowDirs[0] != allowed {
		t.Fatalf("workspace.access.add Go-owned result: %+v", added)
	}
	reject(capability.WorkspaceAccessAdd, map[string]string{"ID": "ws_missing", "Path": allowed}, false, desktopprotocol.ErrorNotFound)
	var removed application.WorkspaceView
	success(capability.WorkspaceAccessRemove, map[string]string{"ID": registered.ID, "Path": allowed}, false, &removed)
	if removed.ID != registered.ID || len(removed.AllowDirs) != 0 {
		t.Fatalf("workspace.access.remove Go-owned result: %+v", removed)
	}
	reject(capability.WorkspaceAccessRemove, map[string]string{"ID": "ws_missing", "Path": allowed}, false, desktopprotocol.ErrorNotFound)

	if err := os.Rename(root, relocatedRoot); err != nil {
		t.Fatal(err)
	}
	var relocated application.WorkspaceRelocation
	success(capability.WorkspaceRelocate, application.WorkspaceRelocateRequest{ID: registered.ID, Path: relocatedRoot}, false, &relocated)
	if relocated.Before.ID != registered.ID || relocated.Before.Path != root ||
		relocated.After.ID != registered.ID || relocated.After.Path != relocatedRoot {
		t.Fatalf("workspace.relocate Go-owned result: %+v", relocated)
	}
	if value, err := manager.Get(registered.ID); err != nil || value.Path != relocatedRoot {
		t.Fatalf("relocated registry state=%+v err=%v", value, err)
	}
	reject(capability.WorkspaceRelocate, application.WorkspaceRelocateRequest{ID: "ws_missing", Path: relocatedRoot}, false, desktopprotocol.ErrorNotFound)

	var unregistered application.WorkspaceView
	success(capability.WorkspaceUnregister, map[string]string{"ID": registered.ID}, false, &unregistered)
	if unregistered.ID != registered.ID || unregistered.Path != relocatedRoot {
		t.Fatalf("workspace.unregister typed result: %+v", unregistered)
	}
	reject(capability.WorkspaceUnregister, map[string]string{"ID": registered.ID}, false, desktopprotocol.ErrorNotFound)
	if _, err := os.Stat(filepath.Join(relocatedRoot, workspace.LocalDirName)); err != nil {
		t.Fatalf("unregister removed local workspace state: %v", err)
	}

	var registeredAgain application.WorkspaceView
	success(capability.WorkspaceRegister, map[string]string{"Path": relocatedRoot}, false, &registeredAgain)
	if registeredAgain.ID != registered.ID {
		t.Fatalf("re-register changed canonical identity: %+v vs %+v", registeredAgain, registered)
	}
	sentinel := filepath.Join(relocatedRoot, "project-data.txt")
	if err := os.WriteFile(sentinel, []byte("preserved"), 0600); err != nil {
		t.Fatal(err)
	}
	purgeInput := map[string]any{"Target": registeredAgain.ID, "Confirm": true}
	reject(capability.WorkspacePurge, purgeInput, false, desktopprotocol.ErrorInvalidArgument)
	reject(capability.WorkspacePurge, map[string]any{"Target": registeredAgain.ID, "Confirm": false}, true, desktopprotocol.ErrorInvalidArgument)
	if _, err := os.Stat(filepath.Join(relocatedRoot, workspace.LocalDirName)); err != nil {
		t.Fatalf("unconfirmed purge changed local state: %v", err)
	}
	var purged application.WorkspaceView
	success(capability.WorkspacePurge, purgeInput, true, &purged)
	if purged.ID != registeredAgain.ID || purged.Path != relocatedRoot {
		t.Fatalf("workspace.purge typed result: %+v", purged)
	}
	if _, err := os.Stat(filepath.Join(relocatedRoot, workspace.LocalDirName)); !os.IsNotExist(err) {
		t.Fatalf("confirmed purge retained workspace local state: %v", err)
	}
	if data, err := os.ReadFile(sentinel); err != nil || string(data) != "preserved" {
		t.Fatalf("confirmed purge removed project data: %q, %v", data, err)
	}
	reject(capability.WorkspacePurge, purgeInput, true, desktopprotocol.ErrorNotFound)

	if err := control.Close(); err != nil {
		t.Fatal(err)
	}
	waitSessionReleased(t, registry, binding, credential)
	freshControl, freshBinding, _ := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer freshControl.Close()
	if freshBinding.SessionID == binding.SessionID || freshBinding.RuntimeID != binding.RuntimeID || freshBinding.RunID != binding.RunID {
		t.Fatalf("changed session did not preserve runtime identity: previous=%+v fresh=%+v", binding, freshBinding)
	}
}
