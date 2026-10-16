package cli

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/cli/presentation"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

func serviceCommand() *cobra.Command {
	cmd := &cobra.Command{Use: "service", Short: "Manage independently restartable runtime components"}
	var listJSON, restartJSON, statusJSON, reconnectJSON, restartWait, reconnectWait bool
	var statusWorkspace string
	var statusWait time.Duration
	var statusSince, statusPageAfter, statusPageCursor string
	var statusLongWait time.Duration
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
	status := &cobra.Command{Use: "status [target...]", Short: "Read live scoped status for one, several or all runtime targets", Args: cobra.ArbitraryArgs, RunE: func(cmd *cobra.Command, args []string) error {
		query := application.RuntimeSyncQuery{WorkspaceID: statusWorkspace, Since: statusSince, Wait: statusLongWait, PageAfter: statussync.TargetID(statusPageAfter), PageCursor: statusPageCursor}
		if query.Wait < 0 || query.Wait > 25*time.Second || (query.Wait > 0 && query.Since == "") {
			return errors.New("status --wait requires --since and must be at most 25s")
		}
		for _, name := range args {
			id, err := application.RuntimeServiceTarget(strings.TrimSpace(name))
			if err != nil {
				return err
			}
			query.Targets = append(query.Targets, id)
		}
		if len(query.Targets) == 1 {
			query.Target = query.Targets[0]
			query.Targets = nil
		}
		result, err := application.ReadRuntimeComponents(cmd.Context(), query)
		if err != nil {
			return err
		}
		// Explicitly do not expose owner error messages, prompts or paths.
		if commandResultModeFor(cmd) == resultModeJSON {
			return writeResultJSON(cmd, result)
		}
		presenter := commandPresenter(cmd)
		presenter.StateSection(presentation.StatusInfo, "Runtime components")
		for _, target := range result.Targets {
			value := string(target.Phase) + " · " + string(target.Health)
			if target.Ready {
				value += " · ready"
			}
			if target.OperationStep != "" {
				value += " · " + target.OperationStep
			}
			presenter.Fields(presentation.Field{Label: string(target.ID), Value: value})
		}
		return nil
	}}
	status.Flags().StringVar(&statusWorkspace, "workspace", "", "Limit to a registered workspace")
	status.Flags().StringVar(&statusSince, "since", "", "Opaque scoped cursor for delta synchronization")
	status.Flags().DurationVar(&statusLongWait, "wait", 0, "Long-poll for new status with --since (maximum 25s)")
	status.Flags().StringVar(&statusPageAfter, "page-after", "", "Continue a full snapshot after the last target ID")
	status.Flags().StringVar(&statusPageCursor, "page-cursor", "", "Signed full-snapshot cursor associated with --page-after")
	addJSONResultFlag(status, &statusJSON)
	restart := &cobra.Command{Use: "restart <name>", Short: "Hard-restart one component without restarting CodeMCP", Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		name := strings.TrimSpace(args[0])
		if name == "" {
			return fmt.Errorf("service name is required")
		}
		result, verified, err := executeRuntimeServiceMutation(cmd.Context(), name, restartWait, statusWait)
		if err != nil {
			return err
		}
		if commandResultModeFor(cmd) == resultModeJSON {
			return writeResultJSON(cmd, result)
		}
		if verified {
			renderMutationSuccess(cmd, "Restarted and verified ready: "+name)
		} else {
			renderMutationSuccess(cmd, "Restart initiated for "+name)
		}
		return nil
	}}
	addJSONResultFlag(restart, &restartJSON)
	restart.Flags().BoolVar(&restartWait, "wait", false, "Wait for new target readiness rather than restart ACK")
	restart.Flags().DurationVar(&statusWait, "timeout", 30*time.Second, "Maximum readiness wait with --wait (up to 2m)")
	reconnect := &cobra.Command{Use: "reconnect <name>", Short: "Manually reconnect the OpenAI Tunnel through its existing service owner", Args: cobra.ExactArgs(1), Annotations: map[string]string{canonicalOperationAnnotation: string(capability.RuntimeServiceRestart)}, RunE: func(cmd *cobra.Command, args []string) error {
		name := strings.TrimSpace(args[0])
		if name != "tunnel" {
			return errors.New("reconnect is supported only for the OpenAI Tunnel owner")
		}
		result, verified, err := executeRuntimeServiceMutation(cmd.Context(), name, reconnectWait, statusWait)
		if err != nil {
			return err
		}
		if commandResultModeFor(cmd) == resultModeJSON {
			return writeResultJSON(cmd, result)
		}
		if verified {
			renderMutationSuccess(cmd, "Tunnel reconnected and verified ready")
		} else {
			renderMutationSuccess(cmd, "Tunnel reconnect initiated")
		}
		return nil
	}}
	addJSONResultFlag(reconnect, &reconnectJSON)
	reconnect.Flags().BoolVar(&reconnectWait, "wait", false, "Wait for new Tunnel readiness rather than reconnect ACK")
	reconnect.Flags().DurationVar(&statusWait, "timeout", 30*time.Second, "Maximum readiness wait with --wait (up to 2m)")
	cmd.AddCommand(list, status, restart, reconnect)
	return cmd
}

func executeRuntimeServiceMutation(ctx context.Context, name string, wait bool, timeout time.Duration) (application.RuntimeServiceRestartResult, bool, error) {
	var baseline statussync.Response
	var target statussync.TargetID
	if wait {
		if timeout <= 0 || timeout > 2*time.Minute {
			return application.RuntimeServiceRestartResult{}, false, errors.New("readiness wait timeout must be between 1ns and 2m")
		}
		var err error
		target, err = application.RuntimeServiceTarget(name)
		if err != nil {
			return application.RuntimeServiceRestartResult{}, false, err
		}
		baseline, err = application.ReadRuntimeComponents(ctx, application.RuntimeSyncQuery{Target: target})
		if err != nil {
			return application.RuntimeServiceRestartResult{}, false, err
		}
	}
	result, err := application.RestartRuntimeService(ctx, application.RuntimeServiceRestartInput{Name: name})
	if err != nil {
		return application.RuntimeServiceRestartResult{}, false, err
	}
	if !wait {
		return result, false, nil
	}
	waitCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	_, err = application.WaitRuntimeComponentReady(waitCtx, target, baseline)
	if err != nil {
		return result, false, fmt.Errorf("restart accepted but target readiness not verified: %w", err)
	}
	return result, true, nil
}
