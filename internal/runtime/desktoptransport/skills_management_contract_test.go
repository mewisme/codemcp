package desktoptransport

import (
	"os"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestDesktopSkillInventoryAndConfirmedLocalRemoval(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(item.Path, ".cm", "skills", "local-review")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "SKILL.md"), []byte("---\nname: local-review\ndescription: Local review skill\n---\nUse only local files.\n"), 0600); err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{Skills: application.NewSkillManagementService(manager)}); err != nil {
		t.Fatal(err)
	}
	call := func(id capability.ID, value any, confirmed bool) (any, error) {
		return dispatchDesktopOperation(t.Context(), dispatcher, string(id), mustJSON(t, InvokePayload{Input: mustJSON(t, value), Confirmed: confirmed}))
	}
	scope := application.SkillScopeRequest{WorkspaceID: item.ID}
	list, err := call(capability.SkillInventoryList, application.SkillListRequest{Scope: scope}, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := list.(application.SkillListResult); !ok {
		t.Fatalf("unexpected inventory type: %T", list)
	}
	detail, err := call(capability.SkillInventoryInfo, application.SkillInfoRequest{Scope: scope, Name: "local-review"}, false)
	if err != nil {
		t.Fatal(err)
	}
	if value, ok := detail.(application.SkillView); !ok || value.Name != "local-review" || value.Managed || value.ReadOnly {
		t.Fatalf("unexpected native skill detail: %#v", detail)
	}
	remove := application.SkillRemoveRequest{Scope: scope, Name: "local-review"}
	if _, err := call(capability.SkillRemove, remove, false); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unconfirmed removal: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "SKILL.md")); err != nil {
		t.Fatalf("unconfirmed mutation changed filesystem: %v", err)
	}
	if _, err := call(capability.SkillRemove, application.SkillRemoveRequest{Scope: scope, Name: "../local-review"}, true); err == nil {
		t.Fatal("path traversal was accepted")
	}
	if _, err := call(capability.SkillRemove, application.SkillRemoveRequest{Scope: application.SkillScopeRequest{WorkspaceID: "ws_missing"}, Name: "local-review"}, true); err == nil {
		t.Fatal("missing workspace was accepted")
	}
	if _, err := call(capability.SkillRemove, remove, true); err != nil {
		t.Fatalf("confirmed native removal: %v", err)
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatalf("confirmed removal left skill directory: %v", err)
	}
	if _, err := call(capability.SkillInventoryInfo, application.SkillInfoRequest{Scope: scope, Name: "local-review"}, false); err == nil {
		t.Fatal("removed skill remained in inventory")
	}
}
