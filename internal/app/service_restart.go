package app

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/tools"
)

// RestartableServices lists components that have a repeatable lifecycle.
// Disabled or unconfigured components remain listable so operators can diagnose
// their restart eligibility explicitly rather than silently lose the command.
func (a *App) RestartableServices() []string {
	if a == nil {
		return nil
	}
	services := make([]string, 0, 5)
	if a.Tunnel != nil {
		services = append(services, "tunnel")
	}
	if a.Telegram != nil && a.Config != nil {
		services = append(services, "telegram")
	}
	if a.ApprovalExplain != nil {
		services = append(services, "approval-explain")
	}
	if a.ApprovalNotifications != nil {
		services = append(services, "approval-notifications")
	}
	if a.BackgroundNotifications != nil {
		services = append(services, "background-notifications")
	}
	if a.Upstream != nil {
		for _, server := range a.Upstream.List() {
			if server.Enabled && server.ID != "" {
				services = append(services, "upstream:"+server.ID)
			}
		}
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
	a.serviceRestartMu.Lock()
	defer a.serviceRestartMu.Unlock()
	if !a.running || a.runtimeCtx == nil || a.runtimeCtx.Err() != nil {
		return errors.New("runtime is not ready for independent service restart")
	}
	// New generations must remain attached to the long-lived app context, not
	// the short-lived request context. Check the request before disruption.
	runtimeCtx := a.runtimeCtx
	if err := ctx.Err(); err != nil {
		return err
	}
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
		a.Telegram.Stop()
		return a.Telegram.Reconcile(runtimeCtx, cfg)
	case "approval-explain":
		if a.ApprovalExplain == nil {
			return errors.New("approval explanation service is unavailable")
		}
		a.ApprovalExplain.Stop()
		return a.ApprovalExplain.Start(runtimeCtx)
	case "approval-notifications":
		if a.ApprovalNotifications == nil {
			return errors.New("approval notifications are unavailable")
		}
		a.approvalNotificationsReady.Store(false)
		a.ApprovalNotifications.Stop()
		err := a.ApprovalNotifications.Start(runtimeCtx)
		a.approvalNotificationsReady.Store(err == nil)
		return err
	case "background-notifications":
		if a.BackgroundNotifications == nil {
			return errors.New("background notifications are unavailable")
		}
		a.completionNotificationsReady.Store(false)
		a.BackgroundNotifications.Stop()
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
