package app

import (
	"context"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/history/completion"
	"go.mewis.me/codemcp/internal/notification"
	"go.mewis.me/codemcp/internal/runtime/statussync"
	"go.mewis.me/codemcp/internal/tools"
)

func TestTelegramCompactStatusKeepsCompletionReadinessIndependent(t *testing.T) {
	a, _, _, cleanup := targetActionFixture(t)
	defer cleanup()
	a.CompletionNotifications = &notification.CompletionHook{}
	a.Tools = &tools.Runtime{CompletionHooks: completion.NewCompletionHookBus(completion.HookBusOptions{})}
	a.Notifications = notification.NewCoordinator(notification.CoordinatorOptions{})
	if err := a.Tools.CompletionHooks.Register(a.CompletionNotifications); err != nil {
		t.Fatal(err)
	}
	for _, ready := range []bool{true, false} {
		a.completionNotificationsReady.Store(ready)
		overview := &application.StatusOverview{CompletionNotificationsReady: !ready}
		a.applyTelegramCompactStatus(t.Context(), overview)
		if overview.CompletionNotificationsReady != ready {
			t.Fatalf("completion readiness with owner ready=%t: got %t", ready, overview.CompletionNotificationsReady)
		}
		selected, err := a.telegramGlobalStatusTargets(t.Context(), []statussync.TargetID{"service:completion-notifications"})
		if err != nil || len(selected) != 1 || selected[0].Ready != ready {
			t.Fatalf("completion owner projection with ready=%t: selected=%+v err=%v", ready, selected, err)
		}
		if background, err := a.telegramGlobalStatusTargets(t.Context(), []statussync.TargetID{"service:background-notifications"}); err != nil || len(background) != 1 || background[0].Ready {
			t.Fatalf("background readiness conflated with completion: %+v %v", background, err)
		}
	}
}

func TestTelegramCompactStatusUsesOnlyGoGlobalOwnerProjection(t *testing.T) {
	a, _, _, cleanup := targetActionFixture(t)
	defer cleanup()
	selected, err := a.telegramGlobalStatusTargets(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(selected) != 8 {
		t.Fatalf("missing fixed global targets: %d", len(selected))
	}
	foundCompletion := false
	for _, target := range selected {
		if target.ID == "service:background-notifications" && target.Ready {
			t.Fatal("background notification readiness inferred from completion")
		}
		if target.ID == "service:completion-notifications" {
			foundCompletion = true
		}
	}
	if !foundCompletion {
		t.Fatal("completion notification owner missing from Telegram status projection")
	}
	for _, target := range selected {
		if target.Kind == statussync.KindAgent || target.Kind == statussync.KindWorkspace || target.Kind == statussync.KindApproval || target.Kind == statussync.KindExecution {
			t.Fatalf("Telegram status exposed private instance target: %+v", target)
		}
		if err := target.Validate(); err != nil {
			t.Fatalf("unsafe compact status %s: %v", target.ID, err)
		}
	}
	if _, err := a.telegramGlobalStatusTargets(t.Context(), []statussync.TargetID{"agent:private"}); err == nil {
		t.Fatal("Telegram read gained arbitrary agent target access")
	}
	if _, err := a.telegramGlobalStatusTargets(t.Context(), []statussync.TargetID{"workspace:private"}); err == nil {
		t.Fatal("Telegram read gained arbitrary workspace target access")
	}
	overview := &application.StatusOverview{RuntimeRunning: false, TunnelReady: true, TelegramHealthy: true}
	a.applyTelegramCompactStatus(t.Context(), overview)
	if !overview.RuntimeRunning || overview.TunnelReady || overview.TelegramHealthy {
		t.Fatalf("legacy Telegram status did not follow actual Go owner health: %+v", overview)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := a.telegramGlobalStatusTargets(ctx, nil); err == nil {
		t.Fatal("canceled Telegram status read accessed owner")
	}
}

func TestCompletionHookRegistrationControlsReadinessWithoutBackgroundBridge(t *testing.T) {
	a, _, _, cleanup := targetActionFixture(t)
	defer cleanup()
	bus := completion.NewCompletionHookBus(completion.HookBusOptions{})
	a.Tools = &tools.Runtime{CompletionHooks: bus}
	a.Notifications = notification.NewCoordinator(notification.CoordinatorOptions{})
	a.CompletionNotifications = notification.NewCompletionHook(a.Notifications, notification.CompletionHookOptions{})
	a.completionNotificationsReady.Store(true)
	read := func() statussync.Target {
		t.Helper()
		got, err := a.telegramGlobalStatusTargets(t.Context(), []statussync.TargetID{"service:completion-notifications"})
		if err != nil || len(got) != 1 {
			t.Fatalf("completion status: %+v %v", got, err)
		}
		return got[0]
	}
	if status := read(); status.Ready || status.ReasonCode != "registration_failed" {
		t.Fatalf("unregistered completion hook claimed readiness: %+v", status)
	}
	if err := bus.Register(a.CompletionNotifications); err != nil {
		t.Fatal(err)
	}
	if status := read(); !status.Ready {
		t.Fatalf("registered hook not ready: %+v", status)
	}
	bus.Unregister("notification")
	if status := read(); status.Ready || status.ReasonCode != "registration_failed" {
		t.Fatalf("unregistered hook remained ready: %+v", status)
	}
}

func TestNotificationWorkerObservationsRejectMissingDependenciesAndFailedStarts(t *testing.T) {
	for _, tc := range []struct {
		name                                                  string
		active, dependencies, draining, started, runtimeReady bool
		ready                                                 bool
		reason                                                string
	}{
		{"missing dependency", true, false, false, true, true, false, "dependency_unavailable"},
		{"start failed", false, true, false, false, true, false, "worker_start_failed"},
		{"draining", false, true, true, true, true, false, "not_ready"},
		{"runtime stopped", true, true, false, true, false, false, ""},
		{"active", true, true, false, true, true, true, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			observation := notificationBridgeObservation(tc.active, tc.dependencies, tc.draining, tc.started, tc.runtimeReady)
			if observation.ready != tc.ready || observation.reason != tc.reason {
				t.Fatalf("unsafe notification worker state: %+v", observation)
			}
		})
	}
}
