package telegram

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/instructioncontext"
)

var promptCommandName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]*$`)
var promptWorkspaceID = regexp.MustCompile(`^ws_[a-zA-Z0-9_-]+$`)

// SlashPromptInvocation requires an explicit workspace selector. Telegram chat
// text must never be interpreted as workspace authority by itself.
type SlashPromptInvocation struct {
	Name        string
	WorkspaceID string
	Arguments   []string
}

// ParseSlashPrompt parses /name ws:<workspace-id> [arguments...]. The caller
// must independently authorize the sender and validate workspace membership.
// botUsername is the verified GetMe username, not a value from the message.
func ParseSlashPrompt(text, botUsername string) (SlashPromptInvocation, error) {
	fields := strings.Fields(text)
	if len(fields) == 0 || !strings.HasPrefix(fields[0], "/") {
		return SlashPromptInvocation{}, errors.New("not a slash command")
	}
	command := strings.TrimPrefix(fields[0], "/")
	if at := strings.IndexByte(command, '@'); at >= 0 {
		if botUsername == "" || !strings.EqualFold(command[at+1:], strings.TrimPrefix(botUsername, "@")) {
			return SlashPromptInvocation{}, errors.New("command targets another bot")
		}
		command = command[:at]
	}
	if !promptCommandName.MatchString(command) {
		return SlashPromptInvocation{}, errors.New("invalid prompt command")
	}
	for _, reserved := range instructioncontext.CoreSlashDirectiveNames() {
		if command == reserved {
			return SlashPromptInvocation{}, errors.New("reserved slash directive")
		}
	}
	if len(fields) < 2 || !strings.HasPrefix(fields[1], "ws:") || len(fields[1]) <= 3 {
		return SlashPromptInvocation{}, errors.New("explicit ws:<workspace-id> is required")
	}
	workspaceID := strings.TrimPrefix(fields[1], "ws:")
	if !promptWorkspaceID.MatchString(workspaceID) {
		return SlashPromptInvocation{}, errors.New("invalid workspace selector")
	}
	return SlashPromptInvocation{Name: command, WorkspaceID: workspaceID, Arguments: fields[2:]}, nil
}

// handleSlashPromptPreview is deliberately read-only. Telegram does not expose
// managed-agent spawning through its surface contract. A named Prompt must
// never be a back door for host-local agent execution or approval bypasses.
func (ui *Interface) handleSlashPromptPreview(ctx context.Context, update Update) {
	if ui == nil || ui.runtime == nil || update.Message == nil || len(update.Message.Text) > 4096 {
		return
	}
	owner, ok := ownerFromUpdate(ui.runtime, update)
	if !ok {
		return
	}
	ui.runtime.mu.RLock()
	botUsername := ui.runtime.botUsername
	ui.runtime.mu.RUnlock()
	invocation, err := ParseSlashPrompt(update.Message.Text, botUsername)
	if err != nil {
		return
	}
	args := make(map[string]string, len(invocation.Arguments))
	for _, item := range invocation.Arguments {
		key, value, found := strings.Cut(item, "=")
		if !found || key == "" || len(key) > 64 || len(value) > 1024 {
			_ = ui.runtime.SendScreen(ctx, owner.ChatID, Screen{Rich: BuildRichPresentation(
				NoticeBlock(ToneWarning, "Invalid Prompt arguments", "Use name=value after ws:<workspace-id>."),
			)})
			return
		}
		if _, duplicate := args[key]; duplicate {
			return
		}
		args[key] = value
	}
	value, err := ui.dispatch(ctx, capability.PromptGet, application.PromptGetInput{WorkspaceID: invocation.WorkspaceID, Name: invocation.Name})
	if err != nil {
		return
	}
	stored, ok := value.(instructioncontext.ScopedPrompt)
	if !ok {
		return
	}
	messages, err := instructioncontext.RenderPrompt(stored.Definition, args)
	if err != nil {
		_ = ui.runtime.SendScreen(ctx, owner.ChatID, Screen{Rich: BuildRichPresentation(
			NoticeBlock(ToneWarning, "Prompt arguments are incomplete", "Provide required name=value arguments."),
		)})
		return
	}
	summary := fmt.Sprintf("%d rendered message(s) · %s scope", len(messages), stored.Scope)
	_ = ui.runtime.SendScreen(ctx, owner.ChatID, Screen{Rich: BuildRichPresentation(
		RichBlock{Kind: RichHeading, Title: "/" + invocation.Name, Text: stored.Definition.Description},
		FieldsBlock("Prompt preview", []string{"Workspace", invocation.WorkspaceID}, []string{"Status", summary}),
		NoticeBlock(TonePending, "Read-only preview", "To execute, use the Desktop OpenAI Workspace Prompts launcher or cm prompt run. Telegram does not spawn managed agents."),
	)})
}
