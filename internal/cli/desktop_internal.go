package cli

import (
	"github.com/spf13/cobra"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/runtime/desktoptransport"
	managed "go.mewis.me/codemcp/internal/service"
)

// The native launcher uses this structured pre-runtime adapter for stopped targets.
func internalDesktopCommand() *cobra.Command {
	command := &cobra.Command{Use: "_desktop", Short: "Internal Desktop runtime target adapter", Hidden: true}
	inspect := &cobra.Command{Use: "inspect", Short: "Inspect the local Desktop runtime target", Hidden: true, Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
		target, err := desktoptransport.InspectLocalTarget(cmd.Context())
		if err != nil {
			return err
		}
		return writeResultJSON(cmd, target)
	}}
	markMachineOutput(inspect)
	command.AddCommand(inspect)
	for _, action := range []string{"up", "down", "restart"} {
		var targetID, scope string
		var confirmed bool
		operation := map[string]capability.ID{"up": capability.RuntimeUp, "down": capability.RuntimeDown, "restart": capability.RuntimeRestart}[action]
		child := &cobra.Command{Use: action, Short: "Run the canonical Desktop runtime " + action + " action", Hidden: true, Args: cobra.NoArgs, Annotations: map[string]string{canonicalOperationAnnotation: string(operation)}, RunE: func(cmd *cobra.Command, _ []string) error {
			target, err := desktoptransport.InspectLocalTarget(cmd.Context())
			if err != nil {
				return err
			}
			dispatcher := application.NewDispatcher()
			if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{}); err != nil {
				return err
			}
			result, err := desktoptransport.InvokeTargetLifecycle(cmd.Context(), dispatcher, target, desktopprotocol.TargetID(targetID), cmd.Name(), managed.Scope(scope), confirmed)
			if err != nil {
				return err
			}
			return writeResultJSON(cmd, result)
		}}
		child.Flags().StringVar(&targetID, "target-id", "", "expected runtime target identity")
		child.Flags().StringVar(&scope, "scope", "user", "canonical service scope")
		child.Flags().BoolVar(&confirmed, "confirmed", false, "confirm the canonical operation")
		markMachineOutput(child)
		command.AddCommand(child)
	}
	return command
}
