package application

import (
	"encoding/json"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/instructioncontext"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestSystemOperationsBindCanonicalOwners(t *testing.T) {
	dispatcher := NewDispatcher()
	if err := BindSystemOperations(dispatcher, SystemOperationServices{}); err != nil {
		t.Fatal(err)
	}
	for _, operation := range []capability.ID{
		capability.VersionAbout,
		capability.RuntimeUp, capability.RuntimeDown, capability.RuntimeRestart, capability.RuntimeServiceList, capability.RuntimeServiceRestart,
		capability.UpdateCheck, capability.UpdateApply, capability.InstallRun,
		capability.ProjectContextRead, capability.ToolInventoryRead,
		capability.PromptList, capability.PromptGet, capability.PromptCreate, capability.PromptUpdate, capability.PromptDelete,
	} {
		if dispatcher.handlers[operation] == nil {
			t.Fatalf("canonical system operation %s is not bound", operation)
		}
	}
}

func TestPromptGetOperationRendersOnlyWithExplicitArguments(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	store := instructioncontext.NewPromptStore(item.Path)
	_, err = store.Save(instructioncontext.PromptScopeWorkspace, instructioncontext.PromptDefinition{
		Version: 1, Name: "review", Arguments: []instructioncontext.PromptArgument{{Name: "topic", Required: true}},
		Messages: []instructioncontext.PromptMessage{{Role: "user", Content: instructioncontext.PromptTextContent{Type: "text", Text: "Review {{topic}}"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	dispatcher := NewDispatcher()
	if err := BindSystemOperations(dispatcher, SystemOperationServices{Prompts: &PromptService{Workspaces: manager}}); err != nil {
		t.Fatal(err)
	}
	inputJSON, err := json.Marshal(map[string]string{"workspace_id": item.ID})
	if err != nil {
		t.Fatal(err)
	}
	list, err := dispatcher.Dispatch(t.Context(), DispatchRequest{Operation: capability.PromptList, Input: json.RawMessage(inputJSON)})
	if err != nil {
		t.Fatalf("Desktop prompt.list rejected workspace_id input: %v", err)
	}
	available, ok := list.Value.([]instructioncontext.ScopedPrompt)
	if !ok || len(available) != 1 || available[0].Definition.Name != "review" {
		t.Fatalf("Desktop prompt.list result: %#v", list.Value)
	}
	invalidInput, err := json.Marshal(map[string]any{"workspace_id": item.ID, "unexpected": true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := dispatcher.Dispatch(t.Context(), DispatchRequest{Operation: capability.PromptList, Input: json.RawMessage(invalidInput)}); ErrorCodeOf(err) != ErrorInvalidArgument {
		t.Fatalf("Desktop prompt.list accepted unknown field: %v", err)
	}
	get := func(input any) (any, error) {
		result, err := dispatcher.Dispatch(t.Context(), DispatchRequest{Operation: capability.PromptGet, Input: input})
		return result.Value, err
	}
	definition, err := get(PromptGetInput{WorkspaceID: item.ID, Name: "review"})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := definition.(instructioncontext.ScopedPrompt); !ok {
		t.Fatalf("legacy definition read changed: %T", definition)
	}
	if _, err := get(PromptGetInput{WorkspaceID: item.ID, Name: "review", Arguments: map[string]string{}}); err == nil {
		t.Fatal("missing required Prompt argument accepted")
	}
	value, err := get(PromptGetInput{WorkspaceID: item.ID, Name: "review", Arguments: map[string]string{"topic": "changes"}})
	if err != nil {
		t.Fatal(err)
	}
	rendered, ok := value.(map[string]any)
	if !ok {
		t.Fatalf("rendered result type: %T", value)
	}
	messages, ok := rendered["messages"].([]instructioncontext.PromptMessage)
	if !ok || len(messages) != 1 || messages[0].Content.Text != "Review changes" {
		t.Fatalf("rendered messages: %#v", rendered)
	}
	raw, err := json.Marshal(map[string]any{"workspace_id": item.ID, "name": "review", "arguments": map[string]string{"topic": "Desktop"}})
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := get(json.RawMessage(raw))
	if err != nil {
		t.Fatal(err)
	}
	backendMessages := decoded.(map[string]any)["messages"].([]instructioncontext.PromptMessage)
	if len(backendMessages) != 1 || backendMessages[0].Content.Text != "Review Desktop" {
		t.Fatalf("Desktop JSON operation did not render argument: %#v", decoded)
	}
}
