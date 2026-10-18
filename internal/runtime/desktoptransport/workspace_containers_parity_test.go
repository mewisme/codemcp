//go:build linux

package desktoptransport

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestDesktopWorkspaceContainersAuthenticatedOwnerRoundtrip(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	manager := workspace.NewManager(filepath.Join(root, "workspaces.json"))
	registered, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindWorkspaceOperations(dispatcher, application.NewWorkspaceService(manager, nil)); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{
		capability.WorkspaceContainerList, capability.WorkspaceContainerShow,
		capability.WorkspaceContainerMembershipList, capability.WorkspaceContainerCreate,
		capability.WorkspaceContainerRename, capability.WorkspaceContainerAdd,
		capability.WorkspaceContainerRemove, capability.WorkspaceContainerDelete,
	} {
		spec, ok := capability.Lookup(id)
		if !ok || !dispatcher.Bound(id) || spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator {
			t.Fatalf("container capability %s lacks canonical operator binding", id)
		}
		contract, ok := spec.Surface(capability.SurfaceDesktop)
		if !ok || contract.State == capability.SurfaceExempt {
			t.Fatalf("container operation %s not available to Desktop", id)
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
		if frame.Envelope.RequestID != requestID || frame.Envelope.Kind != desktopprotocol.KindResponse {
			t.Fatalf("uncorrelated container result: %+v", frame.Envelope)
		}
		return frame.Envelope
	}
	ok := func(operation capability.ID, input any, confirmed bool, target any) {
		t.Helper()
		response := call(operation, input, confirmed)
		if response.Error != nil {
			t.Fatalf("%s: %+v", operation, response.Error)
		}
		if err := json.Unmarshal(response.Payload, target); err != nil {
			t.Fatalf("%s typed payload: %v", operation, err)
		}
	}
	reject := func(operation capability.ID, input any, confirmed bool, code desktopprotocol.ErrorCode) {
		t.Helper()
		response := call(operation, input, confirmed)
		if response.Error == nil || response.Error.Code != code || len(response.Payload) != 0 {
			t.Fatalf("%s accepted invalid operation: %+v", operation, response)
		}
	}
	var created application.WorkspaceContainerView
	ok(capability.WorkspaceContainerCreate, map[string]string{"Name": "Platform"}, false, &created)
	if created.ID == "" || created.Name != "Platform" {
		t.Fatalf("incorrect Go-owned container: %+v", created)
	}
	var list []application.WorkspaceContainerView
	ok(capability.WorkspaceContainerList, map[string]any{}, false, &list)
	if len(list) != 1 || list[0].ID != created.ID {
		t.Fatalf("container list not sourced from Go owner: %+v", list)
	}
	var shown application.WorkspaceContainerView
	ok(capability.WorkspaceContainerShow, map[string]string{"ID": created.ID}, false, &shown)
	if shown.ID != created.ID || shown.Name != created.Name {
		t.Fatalf("container show identity mismatch: %+v", shown)
	}
	reject(capability.WorkspaceContainerShow, map[string]string{"ID": "unknown-container"}, false, desktopprotocol.ErrorNotFound)
	reject(capability.WorkspaceContainerShow, map[string]any{"ID": created.ID, "RunID": string(binding.RunID)}, false, desktopprotocol.ErrorInvalidArgument)
	var members application.WorkspaceContainerView
	ok(capability.WorkspaceContainerAdd, map[string]any{"ContainerID": created.ID, "WorkspaceIDs": []string{registered.ID}}, false, &members)
	if len(members.WorkspaceIDs) != 1 || members.WorkspaceIDs[0] != registered.ID {
		t.Fatalf("membership not assigned by Go owner: %+v", members)
	}
	var memberships []application.WorkspaceContainerView
	ok(capability.WorkspaceContainerMembershipList, map[string]string{"WorkspaceID": registered.ID}, false, &memberships)
	if len(memberships) != 1 || memberships[0].ID != created.ID {
		t.Fatalf("scoped membership result mismatch: %+v", memberships)
	}
	var detached application.WorkspaceContainerView
	ok(capability.WorkspaceContainerRemove, map[string]any{"ContainerID": created.ID, "WorkspaceIDs": []string{registered.ID}}, false, &detached)
	if len(detached.WorkspaceIDs) != 0 {
		t.Fatalf("Go owner did not detach membership: %+v", detached)
	}
	var renamed application.WorkspaceContainerView
	ok(capability.WorkspaceContainerRename, map[string]string{"ID": created.ID, "Name": "Platform Core"}, false, &renamed)
	if renamed.ID != created.ID || renamed.Name != "Platform Core" {
		t.Fatalf("canonical rename not persisted: %+v", renamed)
	}
	reject(capability.WorkspaceContainerDelete, map[string]string{"ID": created.ID}, false, desktopprotocol.ErrorInvalidArgument)
	var deleted application.WorkspaceContainerView
	ok(capability.WorkspaceContainerDelete, map[string]string{"ID": created.ID}, true, &deleted)
	if deleted.ID != created.ID {
		t.Fatalf("container deletion result was not correlated: %+v", deleted)
	}
	reject(capability.WorkspaceContainerShow, map[string]string{"ID": created.ID}, false, desktopprotocol.ErrorNotFound)
}
