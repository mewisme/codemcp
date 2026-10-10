package tools_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/instructioncontext"
	"go.mewis.me/codemcp/internal/tools"
)

func TestPromptManagementToolRespectsBoundWorkspaceBeforeMutation(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	runtime := tools.NewRuntime()
	runtime.SetPromptProvider(application.NewAgentPromptProvider(runtime.Workspaces))
	allowed, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	other, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ctx := tools.WithBoundWorkspace(context.Background(), allowed.ID)
	definition := map[string]any{
		"version": 1, "name": "review",
		"messages": []any{map[string]any{"role": "user", "content": map[string]any{"type": "text", "text": "Hello"}}},
	}
	denied, err := runtime.Call(ctx, "create_prompt", map[string]any{"workspace_id": other.ID, "definition": definition})
	if err == nil && !denied.IsError {
		t.Fatalf("cross-workspace prompt mutation allowed: %#v", denied)
	}
	if _, err := instructioncontext.NewPromptStore(other.Path).GetInScope(instructioncontext.PromptScopeWorkspace, "review"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cross-workspace mutation persisted: %v", err)
	}
	created, err := runtime.Call(ctx, "create_prompt", map[string]any{"workspace_id": allowed.ID, "definition": definition})
	if err != nil || created.IsError {
		t.Fatalf("authorized prompt mutation failed: %#v %v", created, err)
	}
	if _, err := instructioncontext.NewPromptStore(allowed.Path).GetInScope(instructioncontext.PromptScopeWorkspace, "review"); err != nil {
		t.Fatalf("authorized prompt definition not persisted: %v", err)
	}
}

func TestResolvePromptInvocationUsesAuthorizedWorkspaceAndRenderedMessages(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	t.Setenv("HOME", t.TempDir())
	runtime := tools.NewRuntime()
	runtime.SetPromptProvider(application.NewAgentPromptProvider(runtime.Workspaces))
	allowed, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	other, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	store := instructioncontext.NewPromptStore(allowed.Path)
	definition := instructioncontext.PromptDefinition{
		Version: 1, Name: "commit", Messages: []instructioncontext.PromptMessage{{Role: "user", Content: instructioncontext.PromptTextContent{Type: "text", Text: "Global commit"}}},
	}
	if _, err := store.Save(instructioncontext.PromptScopeGlobal, definition); err != nil {
		t.Fatal(err)
	}
	definition.Messages[0].Content.Text = "Workspace commit"
	if _, err := store.Save(instructioncontext.PromptScopeWorkspace, definition); err != nil {
		t.Fatal(err)
	}
	ctx := tools.WithBoundWorkspace(context.Background(), allowed.ID)
	invoke := func(message string, arguments map[string]any) tools.Result {
		t.Helper()
		args := map[string]any{"workspace_id": allowed.ID, "message": message}
		if arguments != nil {
			args["arguments"] = arguments
		}
		result, err := runtime.Call(ctx, "resolve_prompt_invocation", args)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	resolved := invoke("/commit", nil)
	if resolved.IsError {
		t.Fatalf("/commit resolution failed: %#v", resolved)
	}
	data, ok := resolved.StructuredContent.(map[string]any)
	if !ok || data["name"] != "commit" {
		t.Fatalf("invalid resolution: %#v", resolved.StructuredContent)
	}
	prompt, ok := data["prompt"].(map[string]any)
	if !ok || prompt["scope"] != instructioncontext.PromptScopeWorkspace {
		t.Fatalf("workspace override not selected: %#v", data)
	}
	messages, ok := prompt["messages"].([]instructioncontext.PromptMessage)
	if !ok || len(messages) != 1 || messages[0].Content.Text != "Workspace commit" {
		t.Fatalf("messages not rendered: %#v", prompt["messages"])
	}
	for _, message := range []string{"/plan", "/create-skill", "/missing", "/COMMIT", "/commit /plan", "/commit,", "//commit"} {
		if result := invoke(message, nil); !result.IsError {
			t.Errorf("unexpected Prompt execution for %q: %#v", message, result)
		}
	}
	denied, err := runtime.Call(ctx, "resolve_prompt_invocation", map[string]any{"workspace_id": other.ID, "message": "/commit"})
	if err == nil && !denied.IsError {
		t.Fatalf("cross-workspace Prompt read allowed: %#v", denied)
	}
	definition.Name = "review"
	definition.Arguments = []instructioncontext.PromptArgument{{Name: "topic", Required: true}}
	definition.Messages[0].Content.Text = "Review {{topic}}"
	if _, err := store.Save(instructioncontext.PromptScopeWorkspace, definition); err != nil {
		t.Fatal(err)
	}
	if result := invoke("/review", nil); !result.IsError {
		t.Fatalf("missing required argument accepted: %#v", result)
	}
	withArgs := invoke("/review", map[string]any{"topic": "changes"})
	if withArgs.IsError {
		t.Fatalf("prompt arguments failed: %#v", withArgs)
	}
	data = withArgs.StructuredContent.(map[string]any)
	prompt = data["prompt"].(map[string]any)
	messages = prompt["messages"].([]instructioncontext.PromptMessage)
	if messages[0].Content.Text != "Review changes" {
		t.Fatalf("argument was not rendered: %#v", messages)
	}
	skillRoot := filepath.Join(allowed.Path, ".cm", "skills", "commit")
	if err := os.MkdirAll(skillRoot, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillRoot, "SKILL.md"), []byte("---\nname: commit\ndescription: A Skill that shadows the Prompt shortcut\n---\n# Commit\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if result := invoke("/commit", nil); !result.IsError {
		t.Fatalf("Prompt shadowed same-named Skill: %#v", result)
	}
}
