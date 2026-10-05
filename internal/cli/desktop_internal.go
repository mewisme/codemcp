package cli

import (
	"errors"
	"strings"

	"github.com/spf13/cobra"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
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
	var bootstrapTargetID string
	bootstrap := &cobra.Command{Use: "bootstrap", Short: "Issue a short-lived Desktop launcher bootstrap ticket", Hidden: true, Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
		expected := strings.TrimSpace(bootstrapTargetID)
		if expected == "" {
			return errors.New("runtime target identity is required")
		}
		result, err := runtimecontrol.RequestDesktopBootstrapAt(cmd.Context(), config.RootPath(), expected)
		if err != nil {
			return err
		}
		return writeResultJSON(cmd, result)
	}}
	bootstrap.Flags().StringVar(&bootstrapTargetID, "target-id", "", "expected runtime target identity")
	markMachineOutput(bootstrap)
	command.AddCommand(bootstrap)
	setup := &cobra.Command{Use: "setup", Short: "Inspect and provision Desktop runtime setup", Hidden: true}
	setupInspect := &cobra.Command{Use: "inspect", Short: "Inspect resumable Desktop runtime setup", Hidden: true, Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
		result, err := desktoptransport.InspectLocalSetup(cmd.Context(), application.NewSetupService())
		if err != nil {
			return err
		}
		return writeResultJSON(cmd, result)
	}}
	markMachineOutput(setupInspect)
	setup.AddCommand(setupInspect)
	for _, action := range []string{"execute", "verify"} {
		var targetID, stepID string
		child := &cobra.Command{Use: action, Short: "Run Desktop setup " + action, Hidden: true, Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
			expected := desktopprotocol.TargetID(targetID)
			switch cmd.Name() {
			case "execute":
				result, err := desktoptransport.ExecuteLocalSetup(cmd.Context(), application.NewSetupService(), expected, stepID)
				if err != nil {
					return err
				}
				return writeResultJSON(cmd, result)
			default:
				result, err := desktoptransport.VerifyLocalSetup(cmd.Context(), application.NewSetupService(), expected, stepID)
				if err != nil {
					return err
				}
				return writeResultJSON(cmd, result)
			}
		}}
		child.Flags().StringVar(&targetID, "target-id", "", "expected runtime target identity")
		child.Flags().StringVar(&stepID, "step-id", "", "stable setup step identity")
		markMachineOutput(child)
		setup.AddCommand(child)
	}
	command.AddCommand(setup)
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
