package app

import (
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/notification"
)

// shellNotificationAllowed fails closed when persisted configuration and the
// running notification policy disagree. This protects against stale runtime
// snapshots and notifications queued before a config change.
func (a *App) shellNotificationAllowed(message notification.Message) bool {
	if a == nil || a.Config == nil || !shellNotificationEnabled(a.Config.Snapshot(), message.Kind) {
		return false
	}
	persisted, err := config.LoadRuntime()
	return err == nil && shellNotificationEnabled(persisted, message.Kind)
}

func shellNotificationEnabled(cfg config.Config, kind notification.Kind) bool {
	switch kind {
	case notification.KindApprovalPending, notification.KindApprovalResolved, notification.KindApprovalUpdated:
		return cfg.Notifications.Approval.Enabled && cfg.Notifications.Approval.Shell
	case notification.KindCompletionAccepted:
		return cfg.Notifications.Completion.Enabled && cfg.Notifications.Completion.Shell
	case notification.KindBackgroundJobFinished:
		return cfg.Notifications.BackgroundJob.Enabled && cfg.Notifications.BackgroundJob.Shell
	default:
		return false
	}
}
