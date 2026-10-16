package application

import (
	"context"
	"errors"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/approval"
)

func TestApprovalExplanationManualRestartWaitsForPreviousGeneration(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	service := NewApprovalExplainService(approval.NewManager("restart-test"), nil, nil)
	if err := service.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	service.wg.Add(1) // Simulate an in-flight inference still draining.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Millisecond)
	defer cancel()
	if err := service.StopContext(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("blocked explanation did not signal timeout: %v", err)
	}
	if err := service.Start(context.Background()); err == nil {
		t.Fatal("new explanations started while previous inference was draining")
	}
	service.wg.Done()
	ctx2, cancel2 := context.WithTimeout(context.Background(), time.Second)
	defer cancel2()
	if err := service.StopContext(ctx2); err != nil {
		t.Fatalf("late drain did not recover: %v", err)
	}
	if err := service.Start(context.Background()); err != nil {
		t.Fatalf("restart after drain failed: %v", err)
	}
	service.Stop()
}
