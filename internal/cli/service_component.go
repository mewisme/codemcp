package cli

import (
	"fmt"
	"strings"

	"github.com/spf13/cobra"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/cli/presentation"
)

func serviceCommand() *cobra.Command {
	cmd := &cobra.Command{Use: "service", Short: "Manage independently restartable runtime components"}
	var listJSON, restartJSON bool
	list := &cobra.Command{Use: "list", Short: "List components with independent restart support", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
		result, err := application.ListRuntimeServices(cmd.Context())
		if err != nil {
			return err
		}
		if commandResultModeFor(cmd) == resultModeJSON {
			return writeResultJSON(cmd, result)
		}
		presenter := commandPresenter(cmd)
		presenter.StateSection(presentation.StatusInfo, "Independently restartable services")
		for _, name := range result.Services {
			presenter.Fields(presentation.Field{Label: name, Value: "supported"})
		}
		return nil
	}}
	addJSONResultFlag(list, &listJSON)
	restart := &cobra.Command{Use: "restart <name>", Short: "Hard-restart one component without restarting CodeMCP", Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		name := strings.TrimSpace(args[0])
		if name == "" {
			return fmt.Errorf("service name is required")
		}
		result, err := application.RestartRuntimeService(cmd.Context(), application.RuntimeServiceRestartInput{Name: name})
		if err != nil {
			return err
		}
		if commandResultModeFor(cmd) == resultModeJSON {
			return writeResultJSON(cmd, result)
		}
		renderMutationSuccess(cmd, "Restart initiated for "+name)
		return nil
	}}
	addJSONResultFlag(restart, &restartJSON)
	cmd.AddCommand(list, restart)
	return cmd
}
