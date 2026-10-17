package app

import (
	"context"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/telegram"
	"go.mewis.me/codemcp/internal/tunnel"
)

func (a *App) telegramStatusOverview(ctx context.Context) (application.StatusOverview, error) {
	if a == nil || a.Config == nil {
		return application.StatusOverview{}, nil
	}
	cfg := a.Config.Snapshot()
	health := a.Telegram.Health()
	tunnelSnapshot := a.Tunnel.Snapshot()
	tunnelStatus := tunnel.PublicStatus(tunnelSnapshot.Status)
	lastSuccessfulPoll := ""
	if !tunnelStatus.PollLastSuccess.IsZero() {
		lastSuccessfulPoll = tunnelStatus.PollLastSuccess.UTC().Format(time.RFC3339Nano)
	}
	semanticHealth := a.Tools.Semantic.Health()
	typeSafeService := application.NewTypeSafeService()
	typeSafeService.LoadConfig = func() (config.Config, error) { return cfg, nil }
	typeSafeStatus, _ := typeSafeService.Status(ctx)
	completionHookReady := a.completionNotificationsReady.Load() &&
		a.CompletionNotifications != nil && a.Notifications != nil &&
		a.Tools != nil && a.Tools.CompletionHooks != nil &&
		a.Tools.CompletionHooks.Registered("notification")
	approvalNotificationsReady := false
	if a.ApprovalNotifications != nil && a.approvalNotificationsReady.Load() {
		active, dependencies, draining := a.ApprovalNotifications.Snapshot()
		approvalNotificationsReady = active && dependencies && !draining
	}
	overview := application.StatusOverview{
		RuntimeRunning:               a.runtimeRunning(),
		MCPHTTPEnabled:               cfg.HTTP.MCP.Enabled,
		TunnelEnabled:                cfg.Tunnel.Enabled,
		TunnelConfigured:             tunnelSnapshot.Configured,
		TunnelRunning:                tunnelStatus.Running,
		TunnelReady:                  tunnelStatus.Ready,
		TunnelRestarting:             tunnelStatus.Restarting,
		TunnelLastError:              tunnelStatus.LastError,
		TunnelPollFailures:           tunnelStatus.PollFailures,
		TunnelPollErrorCode:          tunnelStatus.PollErrorCode,
		TunnelPollHTTPStatus:         tunnelStatus.PollHTTPStatus,
		TunnelPollRequestID:          tunnelStatus.PollRequestID,
		TunnelPollLastSuccess:        lastSuccessfulPoll,
		TelegramEnabled:              cfg.Telegram.Enabled,
		TelegramConfigured:           health.TokenConfigured && health.AuthorizationConfigured,
		TelegramRunning:              health.Running,
		TelegramHealthy:              health.Running && health.PollingHealthy && health.AuthorizationConfigured,
		TelegramTopicsEnabled:        cfg.Telegram.TopicsEnabled,
		TelegramTopicsSupported:      health.TopicsSupported,
		TelegramTopicsEffective:      health.TopicsEffective,
		TelegramTopicsStoreHealthy:   health.TopicStoreHealthy,
		TelegramTopicsRepairing:      health.TopicReconcilePending,
		TelegramTopicsError:          health.TopicLastError,
		LogsMiniAppEnabled:           cfg.Telegram.LogsMiniApp.Enabled,
		LogsMiniAppAvailable:         health.LogsMiniApp.DependencyAvailable,
		LogsMiniAppEffective:         health.LogsMiniApp.State == telegram.MiniAppReady,
		TypeSafeEnabled:              cfg.Integrations.TypeSafe.Enabled,
		TypeSafeConfigured:           typeSafeStatus.APIKeyConfigured,
		TypeSafeAvailable:            semanticHealth.Available && semanticHealth.Provider == typeSafeSemanticProvider,
		SemanticApprovalEnabled:      cfg.Approval.Semantic.Enabled,
		SemanticApprovalEffective:    cfg.Approval.Semantic.Enabled && semanticHealth.Available,
		ApprovalNotificationsReady:   approvalNotificationsReady,
		CompletionNotificationsReady: completionHookReady,
	}
	a.applyTelegramCompactStatus(ctx, &overview)
	return overview, nil
}

func (a *App) StatusOverview(ctx context.Context) (application.StatusOverview, error) {
	return a.telegramStatusOverview(ctx)
}
