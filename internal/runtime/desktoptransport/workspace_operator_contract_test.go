package desktoptransport

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestDesktopWorkspaceFullOperatorLifecycleUsesCanonicalGoOwner(t *testing.T) {
	configRoot := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", configRoot)
	root := t.TempDir()
	allowed := t.TempDir()
	service := application.NewWorkspaceService(
		workspace.NewManager(filepath.Join(configRoot, "workspaces.json")),
		func(context.Context) error { return nil },
	)
	dispatcher := application.NewDispatcher()
	if err := application.BindWorkspaceOperations(dispatcher, service); err != nil {
		t.Fatal(err)
	}
	invoke := func(id capability.ID, input any, confirmed bool) (any, error) {
		t.Helper()
		data, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		payload, err := json.Marshal(InvokePayload{Input: data, Confirmed: confirmed})
		if err != nil {
			t.Fatal(err)
		}
		return dispatchDesktopOperation(t.Context(), dispatcher, string(id), payload)
	}
	registered, err := invoke(capability.WorkspaceRegister, map[string]any{"Path": root}, false)
	if err != nil {
		t.Fatal(err)
	}
	ws := registered.(application.WorkspaceView)
	if ws.Path != root {
		t.Fatalf("workspace path %s", ws.Path)
	}
	for _, id := range []capability.ID{capability.WorkspaceList, capability.WorkspaceShow, capability.WorkspaceAccessList} {
		input := map[string]any{}
		if id != capability.WorkspaceList {
			input["ID"] = ws.ID
		}
		if _, err := invoke(id, input, false); err != nil {
			t.Fatalf("%s: %v", id, err)
		}
	}
	if _, err := invoke(capability.WorkspaceAccessAdd, map[string]any{"ID": ws.ID, "Path": allowed}, false); err != nil {
		t.Fatal(err)
	}
	access, err := invoke(capability.WorkspaceAccessList, map[string]any{"ID": ws.ID}, false)
	if err != nil {
		t.Fatal(err)
	}
	roots := access.([]string)
	if len(roots) != 1 || roots[0] != allowed {
		t.Fatalf("allow dirs=%#v", roots)
	}
	if _, err := invoke(capability.WorkspaceAccessRemove, map[string]any{"ID": ws.ID, "Path": allowed}, false); err != nil {
		t.Fatal(err)
	}
	created, err := invoke(capability.WorkspaceContainerCreate, map[string]any{"Name": "Team"}, false)
	if err != nil {
		t.Fatal(err)
	}
	container := created.(application.WorkspaceContainerView)
	if _, err := invoke(capability.WorkspaceContainerRename, map[string]any{"ID": container.ID, "Name": "Core"}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := invoke(capability.WorkspaceContainerAdd, map[string]any{"ContainerID": container.ID, "WorkspaceIDs": []string{ws.ID}}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := invoke(capability.WorkspaceContainerList, map[string]any{}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := invoke(capability.WorkspaceContainerShow, map[string]any{"ID": container.ID}, false); err != nil {
		t.Fatal(err)
	}
	membership, err := invoke(capability.WorkspaceContainerMembershipList, map[string]any{"WorkspaceID": ws.ID}, false)
	if err != nil {
		t.Fatal(err)
	}
	groups := membership.([]application.WorkspaceContainerView)
	if len(groups) != 1 || groups[0].ID != container.ID {
		t.Fatalf("workspace memberships=%#v", groups)
	}
	if _, err := invoke(capability.WorkspaceContainerRemove, map[string]any{"ContainerID": container.ID, "WorkspaceIDs": []string{ws.ID}}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := invoke(capability.WorkspaceContainerDelete, map[string]any{"ID": container.ID}, false); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unconfirmed container deletion=%v", err)
	}
	if _, err := invoke(capability.WorkspaceContainerDelete, map[string]any{"ID": container.ID}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := invoke(capability.WorkspaceShow, map[string]any{"ID": "missing_ws"}, false); application.ErrorCodeOf(err) != application.ErrorNotFound {
		t.Fatalf("missing workspace=%v", err)
	}
	if _, err := invoke(capability.WorkspacePurge, map[string]any{"Target": ws.ID, "Confirm": true}, false); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unconfirmed purge=%v", err)
	}
	if _, err := invoke(capability.WorkspaceUnregister, map[string]any{"ID": ws.ID}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := invoke(capability.WorkspaceShow, map[string]any{"ID": ws.ID}, false); application.ErrorCodeOf(err) != application.ErrorNotFound {
		t.Fatalf("unregistered workspace=%v", err)
	}
}
