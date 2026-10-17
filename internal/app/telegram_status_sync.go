package app

import (
	"context"
	"errors"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

// Telegram is already authenticated by its own inbound-user/callback owner
// before dispatching StatusOverview. This adapter does NOT expose a runtime
// operator scope to Telegram users: it projects only allowlisted GLOBAL status
// target fields into the legacy overview, with no workspace instances, action
// grants or HTTP loopback calls. The owner remains Go's status hub.

func (a *App) applyTelegramCompactStatus(ctx context.Context, overview *application.StatusOverview) {
	if a == nil || overview == nil {
		return
	}
	ids := []statussync.TargetID{"runtime", "service:tunnel", "service:telegram", "service:telegram-topics", "service:telegram-logs-mini-app", "service:approval-notifications", "service:completion-notifications", "service:background-notifications"}
	targets, err := a.telegramGlobalStatusTargets(ctx, ids)
	if err != nil {
		return
	} // old bootstrap path retains legacy fields
	for _, target := range targets {
		switch target.ID {
		case "runtime":
			overview.RuntimeRunning = target.Ready
		case "service:tunnel":
			overview.TunnelRunning = target.Phase == statussync.PhaseRunning || target.Phase == statussync.PhaseReady
			overview.TunnelReady = target.Ready
		case "service:telegram":
			overview.TelegramRunning = target.Phase == statussync.PhaseRunning || target.Phase == statussync.PhaseReady
			overview.TelegramHealthy = target.Ready
		case "service:telegram-topics":
			overview.TelegramTopicsEffective = target.Ready
		case "service:telegram-logs-mini-app":
			overview.LogsMiniAppEffective = target.Ready
		case "service:approval-notifications":
			overview.ApprovalNotificationsReady = target.Ready
		case "service:completion-notifications":
			overview.CompletionNotificationsReady = target.Ready
		}
	}
}

func (a *App) telegramGlobalStatusTargets(ctx context.Context, requested []statussync.TargetID) ([]statussync.Target, error) {
	if a == nil || ctx == nil {
		return nil, errors.New("Telegram status owner unavailable")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	a.statusHubMu.Lock()
	hub := a.statusHub
	a.statusHubMu.Unlock()
	if hub == nil {
		return nil, errors.New("runtime status hub unavailable")
	}
	runID := hub.RunID()
	ids := []statussync.TargetID{"runtime", "service:tunnel", "service:telegram", "service:telegram-topics", "service:telegram-logs-mini-app", "service:approval-notifications", "service:completion-notifications", "service:background-notifications"}
	scope, err := statussync.NewScope(statussync.Grant{
		SubjectKind: statussync.SubjectRuntimeOperator,
		PrincipalID: "telegram_status_presentation",
		RunID:       runID, TargetIDs: ids, IncludeGlobal: true,
	})
	if err != nil {
		return nil, err
	}
	if len(requested) == 0 {
		requested = ids
	}
	return a.ReadComponentStatuses(scope, runID, "", requested)
}
