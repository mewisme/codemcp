package agent

import (
	"context"
	"time"
)

// An orphan is a physical attempt whose logical claim is already fenced.
// Retaining failed cleanup records consumes only the separate orphan safety
// budget; it never consumes ordinary managed-agent capacity.
type orphanAttempt struct {
	id          ID
	generation  uint64
	backend     Backend
	handle      Handle
	busy        bool
	attempts    uint64
	nextAttempt time.Time
	lastError   string
}

type OrphanStats struct {
	Pending         int
	Cleaning        int
	Ceiling         int
	CleanupFailures int
}

func (manager *Manager) OrphanStats() OrphanStats {
	if manager == nil {
		return OrphanStats{}
	}
	manager.mu.RLock()
	defer manager.mu.RUnlock()
	stats := OrphanStats{Pending: len(manager.orphans), Ceiling: manager.maxOrphans}
	for _, orphan := range manager.orphans {
		if orphan.busy {
			stats.Cleaning++
		}
		if orphan.lastError != "" {
			stats.CleanupFailures++
		}
	}
	return stats
}

func (manager *Manager) orphanLocked(item *entry, generation uint64) bool {
	if item.handle == nil {
		return true
	}
	if !manager.trackOrphanLocked(item.record.ID, generation, item.backend, item.handle) {
		return false
	}
	item.handle = nil
	return true
}

func (manager *Manager) trackOrphanLocked(id ID, generation uint64, backend Backend, handle Handle) bool {
	if handle == nil {
		return true
	}
	if len(manager.orphans) >= manager.maxOrphans {
		return false
	}
	key := AttemptResourceKey(id, generation)
	if _, exists := manager.orphans[key]; exists {
		return false
	}
	manager.orphans[key] = &orphanAttempt{
		id: id, generation: generation, backend: backend, handle: handle,
		nextAttempt: manager.now(),
	}
	return true
}

// reapOrphans starts bounded best-effort physical cleanup outside Manager.mu.
// A failed attempt keeps its safety slot reserved and is retried later.
func (manager *Manager) reapOrphans() {
	if manager == nil {
		return
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.closed {
		return
	}
	now := manager.now()
	for key, item := range manager.orphans {
		if item.busy || now.Before(item.nextAttempt) {
			continue
		}
		item.busy = true
		manager.orphanWorkers.Add(1)
		go manager.cleanupOrphan(key, item)
	}
}

func (manager *Manager) cleanupOrphan(key string, orphan *orphanAttempt) {
	defer manager.orphanWorkers.Done()
	// Orphan retry work shares the same finite physical backend execution
	// slots as cancellation, expiry and terminal-result cleanup.
	manager.cleanupSlots <- struct{}{}
	defer func() { <-manager.cleanupSlots }()
	ctx, cancel := context.WithTimeout(context.Background(), manager.orphanCleanupTimeout)
	_ = orphan.backend.Cancel(ctx, orphan.handle)
	cancel()
	// Closing is independently budgeted even when driver cancellation is slow.
	ctx, cancel = context.WithTimeout(context.Background(), manager.orphanCleanupTimeout)
	var err error
	if closer, ok := orphan.backend.(RetryBackendCloser); ok {
		err = closer.CloseForRetry(ctx, orphan.handle)
	} else {
		err = orphan.backend.Close(ctx, orphan.handle)
	}
	cancel()
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.orphans[key] != orphan {
		return
	}
	if err == nil {
		delete(manager.orphans, key)
		return
	}
	orphan.busy = false
	orphan.attempts++
	orphan.nextAttempt = manager.now().Add(manager.orphanRetryInterval)
	orphan.lastError = BoundError(err)
}

// drainOrphans finishes the current physical attempts and retries unresolved
// ones after shutdown has revoked all logical claim authority. A stubborn
// external backend cannot force indefinite shutdown wait.
func (manager *Manager) drainOrphans(ctx context.Context) error {
	if manager == nil {
		return nil
	}
	manager.mu.Lock()
	for key, orphan := range manager.orphans {
		if orphan.busy {
			continue
		}
		orphan.busy = true
		manager.orphanWorkers.Add(1)
		go manager.cleanupOrphan(key, orphan)
	}
	manager.mu.Unlock()
	done := make(chan struct{})
	go func() { manager.orphanWorkers.Wait(); close(done) }()
	deadline, cancel := context.WithTimeout(context.Background(), 2*manager.orphanCleanupTimeout)
	defer cancel()
	select {
	case <-done:
	case <-deadline.Done():
		return deadline.Err()
	case <-ctx.Done():
		return ctx.Err()
	}
	if pending := manager.OrphanStats().Pending; pending > 0 {
		return context.DeadlineExceeded
	}
	return nil
}

func waitShutdownChannel(ctx context.Context, done <-chan struct{}, budget time.Duration) error {
	if budget <= 0 {
		budget = DefaultOrphanCleanupTimeout
	}
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return context.DeadlineExceeded
	}
}
