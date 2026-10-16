package app

import (
	"context"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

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
