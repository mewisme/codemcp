package application

import (
	"context"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/instructioncontext"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestPromptOperatorCRUDInheritedOverrideAndScopedDelete(t *testing.T) {
	configRoot := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, configRoot)
	if err := configformat.SetRootPath(configRoot); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	service := &PromptService{Workspaces: manager, AllowGlobalMutation: func(context.Context) bool { return true }}
	if _, err := (&PromptService{Workspaces: manager}).Write(t.Context(), PromptWriteRequest{
		Scope: "global", Definition: instructioncontext.PromptDefinition{Version: 1, Name: "denied",
			Messages: []instructioncontext.PromptMessage{{Role: "user", Content: instructioncontext.PromptTextContent{Type: "text", Text: "Private"}}}},
	}); err == nil {
		t.Fatal("global mutation succeeded without operator authorization")
	}
	dispatcher := NewDispatcher()
	if err := BindSystemOperations(dispatcher, SystemOperationServices{Prompts: service}); err != nil {
		t.Fatal(err)
	}
	invoke := func(id capability.ID, input any) (any, error) {
		result, err := dispatcher.Dispatch(t.Context(), DispatchRequest{Operation: id, Input: input})
		return result.Value, err
	}
	def := instructioncontext.PromptDefinition{Version: 1, Name: "review", Description: "Global original",
		Arguments: []instructioncontext.PromptArgument{{Name: "topic", Required: true}},
		Messages:  []instructioncontext.PromptMessage{{Role: "user", Content: instructioncontext.PromptTextContent{Type: "text", Text: "Review {{topic}}"}}},
	}
	_, err = invoke(capability.PromptCreate, PromptWriteRequest{Scope: "global", Definition: def})
	if err != nil {
		t.Fatal(err)
	}
	global, err := invoke(capability.PromptList, PromptListInput{})
	if err != nil || len(global.([]instructioncontext.ScopedPrompt)) != 1 {
		t.Fatalf("global %v %v", global, err)
	}
	inherited, err := invoke(capability.PromptGet, PromptGetInput{WorkspaceID: item.ID, Name: "review"})
	if err != nil || inherited.(instructioncontext.ScopedPrompt).Scope != "global" {
		t.Fatalf("inherited %v %v", inherited, err)
	}
	if _, err = invoke(capability.PromptGet, PromptGetInput{WorkspaceID: item.ID, Name: "review", Arguments: map[string]string{}}); err == nil {
		t.Fatal("missing required argument rendered")
	}
	if _, err = invoke(capability.PromptUpdate, PromptWriteRequest{Scope: "workspace", WorkspaceID: item.ID, Definition: def}); err == nil {
		t.Fatal("update silently created an inherited workspace override")
	}
	def.Description = "Workspace override"
	_, err = invoke(capability.PromptCreate, PromptWriteRequest{Scope: "workspace", WorkspaceID: item.ID, Definition: def})
	if err != nil {
		t.Fatal(err)
	}
	effective, err := invoke(capability.PromptList, PromptListInput{WorkspaceID: item.ID})
	if err != nil || effective.([]instructioncontext.ScopedPrompt)[0].Scope != "workspace" {
		t.Fatalf("override did not shadow global %v %v", effective, err)
	}
	value, err := invoke(capability.PromptGet, PromptGetInput{WorkspaceID: item.ID, Name: "review", Arguments: map[string]string{"topic": "Go"}})
	if err != nil || value.(map[string]any)["messages"].([]instructioncontext.PromptMessage)[0].Content.Text != "Review Go" {
		t.Fatalf("render %v %v", value, err)
	}
	if _, err = invoke(capability.PromptDelete, PromptDeleteRequest{Scope: "workspace", WorkspaceID: item.ID, Name: "review"}); err != nil {
		t.Fatal(err)
	}
	after, err := invoke(capability.PromptGet, PromptGetInput{WorkspaceID: item.ID, Name: "review"})
	if err != nil || after.(instructioncontext.ScopedPrompt).Scope != "global" {
		t.Fatalf("global removed with override %v %v", after, err)
	}
	if _, err = invoke(capability.PromptDelete, PromptDeleteRequest{Scope: "global", WorkspaceID: item.ID, Name: "review"}); err == nil {
		t.Fatal("workspace id accepted for global delete")
	}
}

func TestSkillOperatorBindingsValidateScopeAndPreventUnsafeMutation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dispatcher := NewDispatcher()
	if err = BindSystemOperations(dispatcher, SystemOperationServices{
		Skills: NewSkillManagementService(manager),
	}); err != nil {
		t.Fatal(err)
	}
	invoke := func(id capability.ID, input any) (any, error) {
		result, err := dispatcher.Dispatch(t.Context(), DispatchRequest{Operation: id, Input: input})
		return result.Value, err
	}
	for _, id := range []capability.ID{capability.SkillInventoryList, capability.SkillInventoryInfo,
		capability.SkillInstall, capability.SkillUpdate, capability.SkillRemove} {
		if dispatcher.handlers[id] == nil {
			t.Fatalf("missing skill operation %s", id)
		}
	}
	if _, err = invoke(capability.SkillInventoryList, SkillListRequest{Scope: SkillScopeRequest{WorkspaceID: item.ID}}); err != nil {
		t.Fatal(err)
	}
	if _, err = invoke(capability.SkillInventoryList, SkillListRequest{Scope: SkillScopeRequest{Global: true}}); err != nil {
		t.Fatal(err)
	}
	if _, err = invoke(capability.SkillInventoryList, SkillListRequest{Scope: SkillScopeRequest{Global: true, Workspace: true}}); err == nil {
		t.Fatal("conflicting global/workspace skill scope permitted")
	}
	if _, err = invoke(capability.SkillInventoryInfo, SkillInfoRequest{Scope: SkillScopeRequest{WorkspaceID: item.ID}, Name: "missing_skill"}); err == nil {
		t.Fatal("missing Skill info returned success")
	}
	if _, err = invoke(capability.SkillInstall, SkillAddRequest{Scope: SkillScopeRequest{WorkspaceID: item.ID}, Source: "not a valid source"}); err == nil {
		t.Fatal("unvalidated remote skill source installed")
	}
	if _, err = invoke(capability.SkillRemove, SkillRemoveRequest{Scope: SkillScopeRequest{WorkspaceID: item.ID}, Name: "missing_skill"}); err == nil {
		t.Fatal("remove missing Skill reported success")
	}
}
