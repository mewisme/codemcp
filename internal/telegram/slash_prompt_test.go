package telegram

import (
	"context"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/instructioncontext"
)

func TestParseSlashPrompt(t *testing.T) {
	valid := []string{"/commit ws:ws_abc", "/commit@CodeMCP_Bot ws:ws_abc reason"}
	for _, raw := range valid {
		got, err := ParseSlashPrompt(raw, "codemcp_bot")
		if err != nil || got.Name != "commit" || got.WorkspaceID != "ws_abc" {
			t.Fatalf("%q: %+v %v", raw, got, err)
		}
	}
	for _, raw := range []string{"/commit", "/commit reason", "/commit@other_bot ws:ws_abc", "/commit ws:../bad", "/bad! ws:ws_abc", "/plan ws:ws_abc", "/skill ws:ws_abc"} {
		if _, err := ParseSlashPrompt(raw, "codemcp_bot"); err == nil {
			t.Fatalf("accepted %q", raw)
		}
	}
}

func TestAuthorizedTelegramSlashPromptPreviewDoesNotSpawnAgent(t *testing.T) {
	api := &interactiveTestAPI{}
	runtime := &Runtime{api: api, generation: 1, botUsername: "codemcp_bot",
		config: config.TelegramConfig{Enabled: true, AllowedUserIDs: []int64{42}},
		health: Health{Running: true, Enabled: true, AuthorizationConfigured: true},
	}
	dispatcher := &recordingDispatcher{result: instructioncontext.ScopedPrompt{
		Scope: instructioncontext.PromptScopeWorkspace,
		Definition: instructioncontext.PromptDefinition{Version: 1, Name: "commit", Arguments: []instructioncontext.PromptArgument{{Name: "topic", Required: true}},
			Messages: []instructioncontext.PromptMessage{{Role: "user", Content: instructioncontext.PromptTextContent{Type: "text", Text: "Commit {{topic}}"}}}},
	}}
	ui, err := NewInterface(InterfaceOptions{Runtime: runtime, Dispatcher: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	build := func(sender int64, chatType string, text string) Update {
		return Update{Message: &Message{From: &User{ID: sender}, Chat: Chat{ID: sender, Type: chatType}, Text: text}}
	}
	ui.Handle(t.Context(), build(99, "private", "/commit ws:ws_safe topic=changes"))
	ui.Handle(t.Context(), build(42, "group", "/commit ws:ws_safe topic=changes"))
	ui.Handle(t.Context(), build(42, "private", "/commit@other_bot ws:ws_safe topic=changes"))
	if len(dispatcher.calls) != 0 || len(api.sent) != 0 {
		t.Fatal("unauthorized/cross-bot command reached Prompt service")
	}
	ui.Handle(t.Context(), build(42, "private", "/commit ws:ws_safe topic=changes"))
	if len(dispatcher.calls) != 1 || dispatcher.calls[0].Operation != capability.PromptGet {
		t.Fatalf("unexpected operation: %#v", dispatcher.calls)
	}
	input, ok := dispatcher.calls[0].Input.(application.PromptGetInput)
	if !ok || input.WorkspaceID != "ws_safe" || input.Name != "commit" {
		t.Fatalf("wrong workspace or name: %#v", dispatcher.calls[0].Input)
	}
	if len(api.sent) != 1 {
		t.Fatalf("no preview sent, screens=%d", len(api.sent))
	}
	preview := screenText(api.sent[0])
	if !strings.Contains(preview, "Read-only preview") || !strings.Contains(preview, "/commit") || !strings.Contains(preview, "ws_safe") {
		t.Fatalf("unexpected preview %q", preview)
	}
	ui.Handle(t.Context(), build(42, "private", "/commit ws:ws_safe"))
	if len(api.sent) != 2 || !strings.Contains(screenText(api.sent[1]), "incomplete") {
		t.Fatal("missing required arguments were accepted")
	}
}

func TestRouterUnknownCommandPrecedence(t *testing.T) {
	r := NewRouter()
	builtIn, fallback := 0, 0
	r.RegisterCommand("status", func(_ context.Context, _ Update) { builtIn++ })
	r.RegisterUnknownCommand(func(_ context.Context, _ Update) { fallback++ })
	r.Dispatch(context.Background(), Update{Message: &Message{Text: "/status"}})
	r.Dispatch(context.Background(), Update{Message: &Message{Text: "/custom ws:ws_abc"}})
	if builtIn != 1 || fallback != 1 {
		t.Fatalf("built-in=%d fallback=%d", builtIn, fallback)
	}
}
