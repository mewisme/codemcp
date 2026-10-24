package tools

import (
	"context"
	"errors"

	"go.mewis.me/codemcp/internal/integrations/caveman/localblocks"
	"go.mewis.me/codemcp/internal/workspace"
)

func cavemanLocalSuggestEntry(workspaces *workspace.Manager) Entry {
	return integrationEntry("caveman_local_suggest", "Caveman Local Blocks Suggestions",
		"Opt-in deterministic local suggestions for simple read-only shell commands. Never executes commands, scripts, or external services. Unsupported syntax and commands return no suggestions.",
		`{"type":"object","properties":{"workspace_id":{"type":"string","minLength":1},"command":{"type":"string","maxLength":1024}},"required":["workspace_id","command"],"additionalProperties":false}`,
		`{"type":"array","items":{"type":"object","properties":{"Name":{"type":"string"},"Reason":{"type":"string"},"Equivalent":{"type":"string"}},"required":["Name","Reason","Equivalent"],"additionalProperties":false}}`,
		RiskRead, func(_ context.Context, args map[string]any) (Result, error) {
			for key := range args {
				if key != "workspace_id" && key != "command" {
					return Result{}, errors.New("unsupported caveman local suggest argument")
				}
			}
			if _, err := workspaceFromArgs(workspaces, args); err != nil {
				return Result{}, err
			}
			command, err := requiredString(args, "command")
			if err != nil {
				return Result{}, err
			}
			suggestions := []localblocks.Suggestion{}
			if len(command) <= 1024 {
				suggestions = append(suggestions, localblocks.Suggest(command)...)
			}
			return JSONResult(suggestions), nil
		})
}
