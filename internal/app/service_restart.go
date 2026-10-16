package app

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/tools"
)

// legacyRestartableOwner identifies the current canonical owner behind each
// released cm service name. This is an internal compatibility inventory, not
// a new component registry or a statement about live health/readiness.
// Inspect-only and disabled resources are deliberately not included in the
// legacy /services response; the unified catalog will expose them separately.
type legacyRestartableOwner struct {
	name  string
	owner string
}

func (a *App) legacyRestartableOwners() []legacyRestartableOwner {
	if a == nil {
		return nil
	}
	services := make([]legacyRestartableOwner, 0, 5)
	if a.Tunnel != nil {
		services = append(services, legacyRestartableOwner{"tunnel", "tunnel.Client"})
	}
	if a.Telegram != nil && a.Config != nil {
		services = append(services, legacyRestartableOwner{"telegram", "telegram.Runtime"})
	}
	if a.ApprovalExplain != nil {
		services = append(services, legacyRestartableOwner{"approval-explain", "application.ApprovalExplainService"})
	}
	if a.ApprovalNotifications != nil {
		services = append(services, legacyRestartableOwner{"approval-notifications", "notification.ApprovalBridge"})
	}
	if a.BackgroundNotifications != nil {
		services = append(services, legacyRestartableOwner{"background-notifications", "notification.BackgroundJobBridge"})
	}
	if a.Upstream != nil {
		for _, server := range a.Upstream.List() {
			if server.Enabled && server.ID != "" {
				services = append(services, legacyRestartableOwner{"upstream:" + server.ID, "upstream.Manager"})
			}
		}
	}
	return services
}

// RestartableServices retains the released /services list projection, including
// its ordering and enabled-upstream filter. A list entry only means that the
// runtime has a restart handler; it does not imply that a restart will succeed.
func (a *App) RestartableServices() []string {
	owners := a.legacyRestartableOwners()
	if owners == nil {
		return nil
	}
	services := make([]string, 0, len(owners))
	for _, owner := range owners {
		services = append(services, owner.name)
	}
	return services
}

// RestartService leaves the process and unrelated services running. The caller
// is responsible for excluding application shutdown and configuration reload;
// component-specific restart requests are serialized here.
func (a *App) RestartService(ctx context.Context, name string) error {
	if a == nil {
		return errors.New("runtime is not ready for independent service restart")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	release, err := a.enterLifecycle(ctx)
	if err != nil {
		return err
	}
	defer release()
	phase, _, runtimeCtx := a.lifecycleSnapshot()
	if (phase != lifecycleReady && !a.runtimeRunning()) || runtimeCtx == nil || runtimeCtx.Err() != nil {
		return errors.New("runtime is not ready for independent service restart")
	}
	// Keep a target-specific fence inside the shared App lifecycle reservation.
	target := a.targetLifecycleGate(name)
	target.Lock()
	defer target.Unlock()
	// New generations must remain attached to the long-lived app context, not
	// the short-lived request context. Check the request before disruption.
	if err := ctx.Err(); err != nil {
		return err
	}
	// A partially completed owner restart may still change observable health.
	// Publish after the owner handler returns, even when cleanup reports error.
	defer a.publishComponentStatusActivity("runtime.service", name)
	switch name {
	case "tunnel":
		if a.Tunnel == nil {
			return errors.New("OpenAI tunnel is unavailable")
		}
		if err := a.Tunnel.RestartContext(runtimeCtx); err != nil {
			return err
		}
		// Tunnel startup schedules readiness asynchronously; acknowledge an
		// initiated generation, not a fully ready control-plane connection.
		if !a.Tunnel.Snapshot().Status.Running {
			return errors.New("OpenAI tunnel restart did not start a generation")
		}
		return nil
	case "telegram":
		if a.Telegram == nil || a.Config == nil {
			return errors.New("telegram runtime or configuration is unavailable")
		}
		cfg := a.Config.Snapshot().Telegram
		return a.Telegram.Restart(runtimeCtx, cfg)
	case "approval-explain":
		if a.ApprovalExplain == nil {
			return errors.New("approval explanation service is unavailable")
		}
		if err := a.ApprovalExplain.ValidateRestart(runtimeCtx); err != nil {
			return err
		}
		stopCtx, stopCancel := context.WithTimeout(runtimeCtx, 8*time.Second)
		stopErr := a.ApprovalExplain.StopContext(stopCtx)
		stopCancel()
		if stopErr != nil {
			return fmt.Errorf("approval explanation previous worker did not drain: %w", stopErr)
		}
		return a.ApprovalExplain.Start(runtimeCtx)
	case "approval-notifications":
		if a.ApprovalNotifications == nil {
			return errors.New("approval notifications are unavailable")
		}
		if err := a.ApprovalNotifications.ValidateRestart(runtimeCtx); err != nil {
			return err
		}
		a.approvalNotificationsReady.Store(false)
		stopCtx, stopCancel := context.WithTimeout(runtimeCtx, 8*time.Second)
		stopErr := a.ApprovalNotifications.StopContext(stopCtx)
		stopCancel()
		if stopErr != nil {
			return fmt.Errorf("approval notification previous worker did not drain: %w", stopErr)
		}
		err := a.ApprovalNotifications.Start(runtimeCtx)
		a.approvalNotificationsReady.Store(err == nil)
		return err
	case "background-notifications":
		if a.BackgroundNotifications == nil {
			return errors.New("background notifications are unavailable")
		}
		if err := a.BackgroundNotifications.ValidateRestart(runtimeCtx); err != nil {
			return err
		}
		a.completionNotificationsReady.Store(false)
		stopCtx, stopCancel := context.WithTimeout(runtimeCtx, 8*time.Second)
		stopErr := a.BackgroundNotifications.StopContext(stopCtx)
		stopCancel()
		if stopErr != nil {
			return fmt.Errorf("background notification previous worker did not drain: %w", stopErr)
		}
		err := a.BackgroundNotifications.Start(runtimeCtx)
		a.completionNotificationsReady.Store(err == nil && a.CompletionNotifications != nil)
		return err
	default:
		id, ok := strings.CutPrefix(name, "upstream:")
		if !ok || strings.TrimSpace(id) == "" {
			return fmt.Errorf("service %q does not support independent restart", name)
		}
		if a.Upstream == nil || a.Tools == nil || a.Tools.Registry == nil {
			return errors.New("upstream manager or tool registry is unavailable")
		}
		server, exists := a.Upstream.Get(id)
		if !exists || !server.Enabled {
			return fmt.Errorf("enabled upstream server %q not found", id)
		}
		// Forced tool discovery closes the existing connection and waits for
		// a fresh connect and tools response. Bound it to the request deadline.
		refreshCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
		defer cancel()
		return tools.RestartUpstreamProxy(refreshCtx, a.Tools.Registry, a.Upstream, id)
	}
}
