package app

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/integrations/semantic"
	"go.mewis.me/codemcp/internal/tools"
	"go.mewis.me/codemcp/internal/tunnel"
)

// reloadTestAfterCommit runs after Config.Update and before runtime apply. Tests only.
var reloadTestAfterCommit func()

func (a *App) ReloadConfig(next config.Config) error {
	if a == nil || a.Config == nil || a.Tools == nil {
		return errors.New("runtime is unavailable")
	}
	next = config.NewRuntimeStore(next).Snapshot()
	if err := config.Validate(next); err != nil {
		return err
	}
	release, err := a.enterLifecycle(context.Background())
	if err != nil {
		return err
	}
	defer release()
	phase, _, runtimeCtx := a.lifecycleSnapshot()
	if phase == lifecycleStarting || phase == lifecycleStopping || phase == lifecycleFailed ||
		(phase == lifecycleReady && (runtimeCtx == nil || runtimeCtx.Err() != nil)) {
		return errors.New("runtime lifecycle is unavailable for config reload")
	}
	previous := a.Config.Snapshot()
	typeSafeCandidate, err := a.prepareTypeSafe(next)
	if err != nil {
		return err
	}
	httpChanged := mcpHTTPRuntimeRequired(previous) != mcpHTTPRuntimeRequired(next)
	agentChanged := previous.Agent != next.Agent
	integrationsChanged := !reflect.DeepEqual(previous.Integrations, next.Integrations)
	permissionsChanged := !slices.Equal(previous.Permissions.AllowDirs, next.Permissions.AllowDirs)
	shellPathChanged := !slices.Equal(previous.Shell.Path, next.Shell.Path)
	shellExecutionChanged := previous.Shell.Effective().Execution.Mode != next.Shell.Effective().Execution.Mode
	shellEnvironmentChanged := !reflect.DeepEqual(previous.Shell.Environment, next.Shell.Environment)
	shellWorkspacesChanged := !reflect.DeepEqual(previous.Shell.Workspaces, next.Shell.Workspaces)
	semanticApprovalChanged := previous.Approval.Semantic != next.Approval.Semantic
	telemetryChanged := previous.Telemetry != next.Telemetry
	telegramChanged := previous.Telegram.Enabled != next.Telegram.Enabled ||
		previous.Telegram.TopicsEnabled != next.Telegram.TopicsEnabled ||
		previous.Telegram.LogsMiniApp != next.Telegram.LogsMiniApp ||
		!slices.Equal(previous.Telegram.AllowedUserIDs, next.Telegram.AllowedUserIDs)
	tunnelChanged := previous.Tunnel != next.Tunnel

	if _, err := a.Config.Update(func(config.Config) (config.Config, error) { return next, nil }); err != nil {
		return err
	}
	// On success or rollback, publish only after all owner state transitions
	// have settled; no speculative 'ready' event during an in-flight reload.
	defer a.publishComponentStatusActivity("runtime.config", "")
	if reloadTestAfterCommit != nil {
		reloadTestAfterCommit()
	}
	if err := a.applyRuntimeConfig(next, typeSafeCandidate, httpChanged, agentChanged, integrationsChanged, permissionsChanged, shellPathChanged, shellExecutionChanged, shellEnvironmentChanged, shellWorkspacesChanged, semanticApprovalChanged, telemetryChanged, telegramChanged, tunnelChanged); err != nil {
		_, restoreErr := a.Config.Update(func(config.Config) (config.Config, error) { return previous, nil })
		return errors.Join(err, restoreErr, a.rollbackRuntimeConfig(previous, httpChanged, agentChanged, integrationsChanged, permissionsChanged, shellPathChanged, shellExecutionChanged, shellEnvironmentChanged, shellWorkspacesChanged, semanticApprovalChanged, telemetryChanged, telegramChanged, tunnelChanged))
	}
	return nil
}

func (a *App) applyRuntimeConfig(next config.Config, typeSafeCandidate typeSafeRuntimeCandidate, httpChanged, agentChanged, integrationsChanged, permissionsChanged, shellPathChanged, shellExecutionChanged, shellEnvironmentChanged, shellWorkspacesChanged, semanticApprovalChanged, telemetryChanged, telegramChanged, tunnelChanged bool) error {
	if agentChanged {
		if err := application.ConfigureManagedAgentRuntime(a.Tools.Agents, next); err != nil {
			return err
		}
	}
	if integrationsChanged {
		if err := a.Tools.SyncIntegrations(next.Integrations.Runtime()); err != nil {
			return err
		}
		if a.chatGPTWeb != nil {
			_, _, runtimeCtx := a.lifecycleSnapshot()
			if err := a.chatGPTWeb.ReconcileRuntimeConfig(runtimeCtx); err != nil {
				return err
			}
		}
	}
	if permissionsChanged {
		a.Tools.SetGlobalAllowDirs(next.Permissions.AllowDirs)
	}
	if shellWorkspacesChanged || shellPathChanged || shellExecutionChanged || shellEnvironmentChanged {
		workspacePolicies, err := configuredWorkspaceShellPolicies(next.Shell)
		if err != nil {
			return err
		}
		if err := a.Tools.ApplyShellPolicySnapshot(shellExecutionMode(next.Shell), configuredShellEnvironmentPolicy(next.Shell), workspacePolicies, next.Shell.Path); err != nil {
			return err
		}
	}
	if semanticApprovalChanged {
		a.Tools.SetSemanticApprovalPolicy(semanticApprovalPolicy(next.Approval.Semantic))
	}
	if telemetryChanged && a.ProductTelemetry != nil {
		a.ProductTelemetry.SetEnabled(config.ResolveTelemetryEnabled(next, true).Enabled)
	}
	if a.runtimeRunning() && a.Telegram != nil {
		_, _, runtimeCtx := a.lifecycleSnapshot()
		if err := a.Telegram.Reconcile(runtimeCtx, next.Telegram); err != nil {
			return err
		}
	}
	if httpChanged {
		a.syncMCPHTTP(mcpHTTPRuntimeRequired(next))
	}
	if tunnelChanged && a.Tunnel != nil {
		if err := a.Tunnel.Reconcile(next.Tunnel, cachedTunnelMetadata(next.Tunnel), a.runtimeRunning()); err != nil {
			return err
		}
	}
	return a.commitTypeSafe(typeSafeCandidate)
}

func (a *App) rollbackRuntimeConfig(previous config.Config, httpChanged, agentChanged, integrationsChanged, permissionsChanged, shellPathChanged, shellExecutionChanged, shellEnvironmentChanged, shellWorkspacesChanged, semanticApprovalChanged, telemetryChanged, telegramChanged, tunnelChanged bool) error {
	var rollbackErr error
	if tunnelChanged && a.Tunnel != nil {
		rollbackErr = errors.Join(rollbackErr, a.Tunnel.Reconcile(previous.Tunnel, cachedTunnelMetadata(previous.Tunnel), a.runtimeRunning()))
	}
	if integrationsChanged {
		rollbackErr = errors.Join(rollbackErr, a.Tools.SyncIntegrations(previous.Integrations.Runtime()))
		if a.chatGPTWeb != nil {
			_, _, runtimeCtx := a.lifecycleSnapshot()
			rollbackErr = errors.Join(rollbackErr, a.chatGPTWeb.ReconcileRuntimeConfig(runtimeCtx))
		}
	}
	if agentChanged {
		rollbackErr = errors.Join(rollbackErr, application.ConfigureManagedAgentRuntime(a.Tools.Agents, previous))
	}
	if permissionsChanged {
		a.Tools.SetGlobalAllowDirs(previous.Permissions.AllowDirs)
	}
	if shellWorkspacesChanged || shellPathChanged || shellExecutionChanged || shellEnvironmentChanged {
		workspacePolicies, err := configuredWorkspaceShellPolicies(previous.Shell)
		if err != nil {
			rollbackErr = errors.Join(rollbackErr, err)
		} else {
			rollbackErr = errors.Join(rollbackErr, a.Tools.ApplyShellPolicySnapshot(shellExecutionMode(previous.Shell), configuredShellEnvironmentPolicy(previous.Shell), workspacePolicies, previous.Shell.Path))
		}
	}
	if semanticApprovalChanged {
		a.Tools.SetSemanticApprovalPolicy(semanticApprovalPolicy(previous.Approval.Semantic))
	}
	if telemetryChanged && a.ProductTelemetry != nil {
		a.ProductTelemetry.SetEnabled(config.ResolveTelemetryEnabled(previous, true).Enabled)
	}
	if telegramChanged && a.runtimeRunning() && a.Telegram != nil {
		_, _, runtimeCtx := a.lifecycleSnapshot()
		rollbackErr = errors.Join(rollbackErr, a.Telegram.Reconcile(runtimeCtx, previous.Telegram))
	}
	if httpChanged {
		a.syncMCPHTTP(mcpHTTPRuntimeRequired(previous))
	}
	return rollbackErr
}

func cachedTunnelMetadata(cfg tunnel.Config) *tunnel.Metadata {
	if cfg.ID == "" {
		return nil
	}
	metadata, err := config.LoadTunnelMetadata(cfg.ID)
	if err != nil {
		return nil
	}
	return &metadata
}

func semanticApprovalPolicy(value config.SemanticApprovalConfig) tools.SemanticApprovalPolicy {
	return tools.SemanticApprovalPolicy{
		Enabled:           value.Enabled,
		Provider:          value.Provider,
		Timeout:           time.Duration(value.TimeoutMS) * time.Millisecond,
		MinimumConfidence: value.MinimumConfidence,
		FailMode:          tools.SemanticApprovalAction(value.FailMode),
		Actions: map[semantic.RiskClass]tools.SemanticApprovalAction{
			semantic.RiskLow:      tools.SemanticApprovalAction(value.LowAction),
			semantic.RiskMedium:   tools.SemanticApprovalAction(value.MediumAction),
			semantic.RiskHigh:     tools.SemanticApprovalAction(value.HighAction),
			semantic.RiskCritical: tools.SemanticApprovalAction(value.CriticalAction),
		},
	}
}
