package desktoptransport

import (
	"encoding/json"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/integrations/codegraph"
	"go.mewis.me/codemcp/internal/projectcontext"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestDesktopProjectContextAndCodeGraphStayWorkspaceBound(t *testing.T) {
	configRoot := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", configRoot)
	if err := config.Save(config.Default()); err != nil {
		t.Fatal(err)
	}
	manager := workspace.NewManager(filepath.Join(configRoot, "workspaces.json"))
	item, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{
		ProjectContext: application.NewApplicationProjectContextService(manager),
	}); err != nil {
		t.Fatal(err)
	}
	cfg := config.Default()
	cfg.Integrations.CodeGraph.Enabled = false
	codeGraph := &application.CodeGraphService{
		Workspaces: manager,
		LoadConfig: func() (config.Config, error) { return cfg, nil },
	}
	if err := application.BindCodeGraphOperations(dispatcher, codeGraph); err != nil {
		t.Fatal(err)
	}
	invoke := func(id capability.ID, input any) (any, error) {
		t.Helper()
		rawInput, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		rawPayload, err := json.Marshal(InvokePayload{Input: rawInput})
		if err != nil {
			t.Fatal(err)
		}
		return dispatchDesktopOperation(t.Context(), dispatcher, string(id), rawPayload)
	}
	options := projectcontext.DefaultOptions()
	options.IncludeGit = false
	options.IncludeSkills = false
	options.IncludeMemory = false
	options.MaxInstructionBytes = 32768
	result, err := invoke(capability.ProjectContextRead, map[string]any{
		"WorkspaceID": item.ID,
		"Options":     options,
	})
	if err != nil {
		t.Fatal(err)
	}
	preview, ok := result.(projectcontext.Result)
	if !ok || preview.WorkspaceID != item.ID || preview.Summary.InstructionBytes == 0 {
		t.Fatalf("preview identity/summary=%#v", result)
	}
	state, err := invoke(capability.IntegrationCodeGraphWorkspaceStatus, map[string]any{
		"workspace_id": item.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	index, ok := state.(codegraph.WorkspaceStatus)
	if !ok || index.WorkspaceID != item.ID || index.Runtime.Enabled || index.IndexState != codegraph.IndexUnindexed {
		t.Fatalf("disabled workspace index=%#v", state)
	}
	if _, err := invoke(capability.IntegrationCodeGraphWorkspaceInit, map[string]any{"workspace_id": item.ID}); err == nil {
		t.Fatal("disabled CodeGraph was allowed to initialize an index")
	}
	for _, id := range []capability.ID{
		capability.IntegrationCodeGraphWorkspaceStatus,
		capability.IntegrationCodeGraphWorkspaceInit,
		capability.IntegrationCodeGraphWorkspaceSync,
	} {
		if _, err := invoke(id, map[string]any{"workspace_id": "unregistered_ws"}); err == nil {
			t.Fatalf("%s accepted a foreign workspace", id)
		}
	}
	if _, err := invoke(capability.ProjectContextRead, map[string]any{
		"WorkspaceID": item.ID,
		"Options":     map[string]any{"Path": "../../outside"},
	}); err == nil {
		t.Fatal("project context accepted an escaping subdirectory")
	}
}
