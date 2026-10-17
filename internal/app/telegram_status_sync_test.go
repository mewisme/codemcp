package app

import (
	"context"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/notification"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

func TestTelegramCompactStatusKeepsCompletionReadinessIndependent(t *testing.T) {
	a, _, _, cleanup := targetActionFixture(t)
	defer cleanup()
	a.CompletionNotifications = &notification.CompletionHook{}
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
		if background, err := a.telegramGlobalStatusTargets(t.Context(), []statussync.TargetID{"service:background-notifications"}); err == nil {
			t.Fatalf("background target unexpectedly authorized: %+v", background)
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
	if len(selected) != 7 {
		t.Fatalf("missing fixed global targets: %d", len(selected))
	}
	foundCompletion := false
	for _, target := range selected {
		if target.ID == "service:background-notifications" {
			t.Fatal("background notification readiness leaked into completion status projection")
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
