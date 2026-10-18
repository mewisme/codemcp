package desktoptransport

import (
	"os"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestDesktopSkillInformationScopeAndRemovalAuthorization(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	other, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	skillRoot := filepath.Join(item.Path, ".cm", "skills", "local-fixture")
	if err := os.MkdirAll(skillRoot, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillRoot, "SKILL.md"), []byte("---\nname: local-fixture\ndescription: Workspace-local fixture\n---\nOffline fixture.\n"), 0600); err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{Skills: application.NewSkillManagementService(manager)}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{capability.SkillInventoryInfo, capability.SkillRemove} {
		spec, ok := capability.Lookup(id)
		if !ok || !dispatcher.Bound(id) || spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator {
			t.Fatalf("%s does not have an authenticated Go Desktop owner", id)
		}
		contract, ok := spec.Surface(capability.SurfaceDesktop)
		if !ok || contract.State == capability.SurfaceExempt {
			t.Fatalf("%s not exposed on Desktop", id)
		}
	}
	call := func(id capability.ID, input any, confirmed bool) (any, error) {
		return dispatchDesktopOperation(t.Context(), dispatcher, string(id), mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: confirmed}))
	}
	scope := application.SkillScopeRequest{WorkspaceID: item.ID}
	info, err := call(capability.SkillInventoryInfo, application.SkillInfoRequest{Scope: scope, Name: "local-fixture"}, false)
	if err != nil {
		t.Fatal(err)
	}
	view, ok := info.(application.SkillView)
	if !ok || view.Name != "local-fixture" || view.Description != "Workspace-local fixture" || view.Managed || view.ReadOnly || view.Scope != application.SkillScopeWorkspace {
		t.Fatalf("unexpected Go skill detail: %#v", info)
	}
	for _, tc := range []struct {
		name  string
		scope application.SkillScopeRequest
		skill string
	}{
		{"other workspace", application.SkillScopeRequest{WorkspaceID: other.ID}, "local-fixture"},
		{"missing workspace", application.SkillScopeRequest{WorkspaceID: "ws_missing"}, "local-fixture"},
		{"traversal", scope, "../local-fixture"},
		{"absolute path", scope, "/tmp/local-fixture"},
		{"conflicting scopes", application.SkillScopeRequest{Workspace: true, Global: true}, "local-fixture"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := call(capability.SkillInventoryInfo, application.SkillInfoRequest{Scope: tc.scope, Name: tc.skill}, false); err == nil {
				t.Fatal("out-of-scope skill detail accepted")
			}
			if _, err := call(capability.SkillRemove, application.SkillRemoveRequest{Scope: tc.scope, Name: tc.skill}, true); err == nil {
				t.Fatal("out-of-scope skill removal accepted")
			}
		})
	}
	remove := application.SkillRemoveRequest{Scope: scope, Name: "local-fixture"}
	if _, err := call(capability.SkillRemove, remove, false); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unconfirmed removal: %v", err)
	}
	if _, err := os.Stat(filepath.Join(skillRoot, "SKILL.md")); err != nil {
		t.Fatalf("unconfirmed removal mutated fixture: %v", err)
	}
	result, err := call(capability.SkillRemove, remove, true)
	if err != nil {
		t.Fatal(err)
	}
	removed, ok := result.(application.SkillRemoveResult)
	if !ok || removed.Name != "local-fixture" || removed.Managed || removed.WorkspaceID != item.ID {
		t.Fatalf("wrong removal authority/result: %#v", result)
	}
	if _, err := os.Stat(skillRoot); !os.IsNotExist(err) {
		t.Fatalf("skill retained after confirmed removal: %v", err)
	}
	if _, err := call(capability.SkillInventoryInfo, application.SkillInfoRequest{Scope: scope, Name: "local-fixture"}, false); err == nil {
		t.Fatal("removed skill remains readable")
	}
}
