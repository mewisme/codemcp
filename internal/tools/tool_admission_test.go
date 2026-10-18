package tools

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

func TestToolAdmissionBoundsConcurrentAndQueuedCalls(t *testing.T) {
	admission := newToolAdmission(2, 1)
	releaseA, _, err := admission.acquire(context.Background(), "workspace-a")
	if err != nil {
		t.Fatal(err)
	}
	releaseB, _, err := admission.acquire(context.Background(), "workspace-a")
	if err != nil {
		t.Fatal(err)
	}

	queued := make(chan struct{})
	acquired := make(chan func(), 1)
	failures := make(chan error, 1)
	go func() {
		close(queued)
		release, _, err := admission.acquire(context.Background(), "workspace-a")
		if err != nil {
			failures <- err
			return
		}
		acquired <- release
	}()
	<-queued
	deadline := time.Now().Add(time.Second)
	for {
		_, waiting := admission.snapshot("workspace-a")
		if waiting == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("queued call did not enter admission")
		}
		time.Sleep(time.Millisecond)
	}
	if _, _, err := admission.acquire(context.Background(), "workspace-a"); !errors.Is(err, ErrWorkspaceToolSaturated) {
		t.Fatalf("capacity error: %v", err)
	}
	other, _, err := admission.acquire(context.Background(), "workspace-b")
	if err != nil {
		t.Fatalf("unrelated workspace blocked: %v", err)
	}
	other()
	releaseA()
	select {
	case release := <-acquired:
		release()
	case err := <-failures:
		t.Fatal(err)
	case <-time.After(time.Second):
		t.Fatal("queued call was not admitted")
	}
	releaseB()
	if running, waiting := admission.snapshot("workspace-a"); running != 0 || waiting != 0 {
		t.Fatalf("capacity leaked: running=%d waiting=%d", running, waiting)
	}
}

func TestToolAdmissionCancellationDoesNotLeak(t *testing.T) {
	admission := newToolAdmission(1, 1)
	release, _, err := admission.acquire(context.Background(), "workspace-a")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	if _, _, err := admission.acquire(ctx, "workspace-a"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("timeout = %v", err)
	}
	release()
	var group sync.WaitGroup
	for i := 0; i < 32; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			done, _, err := admission.acquire(ctx, "workspace-a")
			if err == nil {
				done()
			}
		}()
	}
	group.Wait()
	if len(admission.entries) != 0 {
		t.Fatalf("stale entries: %d", len(admission.entries))
	}
}

func TestCriticalAgentLifecycleBypassesToolAdmission(t *testing.T) {
	for _, name := range []string{AgentClaimToolName, AgentCompleteToolName, AgentWaitToolName, AgentCancelToolName, AgentSpawnToolName, AgentSendToolName} {
		if !bypassToolAdmission(name) {
			t.Fatalf("%s must bypass admission", name)
		}
	}
	if bypassToolAdmission("read_text_file") {
		t.Fatal("ordinary tools must be admitted")
	}
}

func TestToolAdmissionGlobalLimitAndRoundRobinFairness(t *testing.T) {
	admission := newToolAdmission(2, 2)
	admission.globalConcurrency = 1
	held, _, err := admission.acquire(context.Background(), "alpha")
	if err != nil {
		t.Fatal(err)
	}
	defer held()
	type outcome struct {
		scope   string
		release func()
		err     error
	}
	got := make(chan outcome, 2)
	for _, scope := range []string{"alpha", "beta"} {
		scope := scope
		go func() {
			release, _, err := admission.acquire(context.Background(), scope)
			got <- outcome{scope: scope, release: release, err: err}
		}()
	}
	deadline := time.Now().Add(time.Second)
	for {
		_, waiting := admission.globalSnapshot()
		if waiting == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("global queue not populated")
		}
		time.Sleep(time.Millisecond)
	}
	held()
	first := <-got
	if first.err != nil {
		t.Fatal(first.err)
	}
	if first.scope != "beta" {
		t.Fatalf("expected queued beta to receive next free slot, got %s", first.scope)
	}
	first.release()
	second := <-got
	if second.err != nil {
		t.Fatal(second.err)
	}
	if second.scope != "alpha" {
		t.Fatalf("expected alpha after beta, got %s", second.scope)
	}
	second.release()
	if running, waiting := admission.globalSnapshot(); running != 0 || waiting != 0 {
		t.Fatalf("leaked global capacity: running=%d waiting=%d", running, waiting)
	}
}

func TestToolAdmissionGlobalBackpressureAndContextCleanup(t *testing.T) {
	admission := newToolAdmission(2, 2)
	admission.globalConcurrency = 1
	admission.globalQueue = 1
	held, _, err := admission.acquire(context.Background(), "alpha")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	ended := make(chan error, 1)
	go func() {
		_, _, err := admission.acquire(ctx, "beta")
		ended <- err
	}()
	deadline := time.Now().Add(time.Second)
	for {
		_, waiting := admission.globalSnapshot()
		if waiting == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("global waiter not pending")
		}
		time.Sleep(time.Millisecond)
	}
	if _, _, err := admission.acquire(context.Background(), "gamma"); !errors.Is(err, ErrWorkspaceToolSaturated) {
		t.Fatalf("global limit error: %v", err)
	}
	cancel()
	if err := <-ended; !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled waiter error: %v", err)
	}
	held()
	if len(admission.entries) != 0 {
		t.Fatalf("global admission entries leaked: %d", len(admission.entries))
	}
}
