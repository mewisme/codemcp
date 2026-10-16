package notification

import (
	"context"
	"errors"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/approval"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
)

func TestApprovalBridgeStopContextPreventsOverlappingWorkerAfterTimeout(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := approval.NewManager("test")
	bridge := NewApprovalBridge(manager.Events(), NewCoordinator(CoordinatorOptions{}), ApprovalBridgeOptions{})
	if err := bridge.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	// Model an in-flight provider/consumer that is still draining despite
	// cancellation. A new WaitGroup.Add must not be admitted during Wait.
	bridge.wg.Add(1)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Millisecond)
	defer cancel()
	if err := bridge.StopContext(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("blocked worker did not time out: %v", err)
	}
	if err := bridge.Start(context.Background()); err == nil {
		t.Fatal("replacement overlapped a draining approval worker")
	}
	bridge.wg.Done()
	resumeCtx, resumeCancel := context.WithTimeout(context.Background(), time.Second)
	defer resumeCancel()
	if err := bridge.StopContext(resumeCtx); err != nil {
		t.Fatalf("late drain never completed: %v", err)
	}
	if err := bridge.Start(context.Background()); err != nil {
		t.Fatalf("safe restart after drain refused: %v", err)
	}
	bridge.Stop()
}

func TestBackgroundBridgeStopContextPreventsOverlappingWorkerAfterTimeout(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	processes := shellruntime.NewProcessManager(nil, nil)
	bridge := NewBackgroundJobBridge(processes, NewCoordinator(CoordinatorOptions{}), BackgroundJobBridgeOptions{})
	if err := bridge.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	bridge.wg.Add(1)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Millisecond)
	defer cancel()
	if err := bridge.StopContext(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("blocked worker did not time out: %v", err)
	}
	if err := bridge.Start(context.Background()); err == nil {
		t.Fatal("replacement overlapped a draining background worker")
	}
	bridge.wg.Done()
	resumeCtx, resumeCancel := context.WithTimeout(context.Background(), time.Second)
	defer resumeCancel()
	if err := bridge.StopContext(resumeCtx); err != nil {
		t.Fatalf("late drain never completed: %v", err)
	}
	if err := bridge.Start(context.Background()); err != nil {
		t.Fatalf("safe restart after drain refused: %v", err)
	}
	bridge.Stop()
}

func TestBridgeStartRejectsAlreadyCancelledParent(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	approvalBridge := NewApprovalBridge(nil, nil, ApprovalBridgeOptions{})
	if err := approvalBridge.Start(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("approval accepted cancelled parent: %v", err)
	}
	backgroundBridge := NewBackgroundJobBridge(nil, nil, BackgroundJobBridgeOptions{})
	if err := backgroundBridge.Start(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("background accepted cancelled parent: %v", err)
	}
}
