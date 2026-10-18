//go:build linux

package desktoptransport

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestDesktopSkillInformationAndRemovalAuthenticatedSocket(t *testing.T) {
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
	second, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	skillRoot := filepath.Join(first.Path, ".cm", "skills", "fixture")
	if err := os.MkdirAll(skillRoot, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillRoot, "SKILL.md"), []byte("---\nname: fixture\ndescription: Offline test skill\n---\nTest.\n"), 0600); err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{
		Skills: application.NewSkillManagementService(manager),
	}); err != nil {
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
	sequence := 0
	call := func(id capability.ID, input any, confirmed bool) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: string(id),
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: confirmed}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		response := frame.Envelope
		if response.Kind != desktopprotocol.KindResponse || response.RequestID != requestID ||
			response.RunID != binding.RunID || response.TargetID != binding.TargetID ||
			response.SessionID != binding.SessionID {
			t.Fatalf("%s escaped authenticated run/session binding: %+v", id, response)
		}
		return response
	}
	firstScope := application.SkillScopeRequest{WorkspaceID: first.ID}
	secondScope := application.SkillScopeRequest{WorkspaceID: second.ID}
	var info application.SkillView
	response := call(capability.SkillInventoryInfo, application.SkillInfoRequest{Scope: firstScope, Name: "fixture"}, false)
	if response.Error != nil {
		t.Fatalf("Go skill owner denied authenticated read: %+v", response.Error)
	}
	if err := json.Unmarshal(response.Payload, &info); err != nil {
		t.Fatal(err)
	}
	if info.Name != "fixture" || info.Scope != application.SkillScopeWorkspace || info.Path != filepath.Join(skillRoot, "SKILL.md") {
		t.Fatalf("Go skill owner returned foreign or incorrect scope: %+v", info)
	}
	for _, bad := range []application.SkillInfoRequest{
		{Scope: secondScope, Name: "fixture"},
		{Scope: firstScope, Name: "../fixture"},
	} {
		if response := call(capability.SkillInventoryInfo, bad, false); response.Error == nil || len(response.Payload) != 0 {
			t.Fatalf("Go owner exposed a foreign or path-shaped skill: %+v", response)
		}
	}
	remove := application.SkillRemoveRequest{Scope: firstScope, Name: "fixture"}
	if response := call(capability.SkillRemove, remove, false); response.Error == nil || len(response.Payload) != 0 {
		t.Fatalf("unconfirmed skill removal reached canonical owner: %+v", response)
	}
	if _, err := os.Stat(filepath.Join(skillRoot, "SKILL.md")); err != nil {
		t.Fatalf("unconfirmed removal deleted fixture: %v", err)
	}
	if response := call(capability.SkillRemove, application.SkillRemoveRequest{Scope: secondScope, Name: "fixture"}, true); response.Error == nil || len(response.Payload) != 0 {
		t.Fatalf("cross-workspace removal succeeded: %+v", response)
	}
	response = call(capability.SkillRemove, remove, true)
	if response.Error != nil {
		t.Fatalf("confirmed skill removal was denied: %+v", response.Error)
	}
	var removed application.SkillRemoveResult
	if err := json.Unmarshal(response.Payload, &removed); err != nil {
		t.Fatal(err)
	}
	if removed.WorkspaceID != first.ID || removed.Name != "fixture" {
		t.Fatalf("Go owner returned invalid terminal removal: %+v", removed)
	}
	if _, err := os.Stat(skillRoot); !os.IsNotExist(err) {
		t.Fatalf("confirmed removal did not remove isolated fixture: %v", err)
	}
	if response := call(capability.SkillInventoryInfo, application.SkillInfoRequest{Scope: firstScope, Name: "fixture"}, false); response.Error == nil {
		t.Fatal("removed skill remains accessible through authenticated Go owner")
	}
}
