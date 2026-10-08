package agent

import (
	"context"
	"errors"
	"time"
)

const stalledAttemptReason = "claimed managed agent stopped returning tool responses"

// StartWatchdog starts the AgentManager-owned inactivity monitor. A runtime
// starts it once after its other startup tasks have succeeded; Shutdown
// terminates it before releasing backend handles.
func (manager *Manager) StartWatchdog() error {
	if manager == nil {
		return errors.New("managed agent manager is unavailable")
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.closed {
		return ErrManagerClosed
	}
	if manager.watchdogStop != nil {
		return nil
	}
	stop, done := make(chan struct{}), make(chan struct{})
	manager.watchdogStop, manager.watchdogDone = stop, done
	interval := manager.watchdogInterval
	go func() {
		defer close(done)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				// The sweep serializes with completion persistence and cancellation.
				manager.SweepStalled()
				manager.reapOrphans()
				manager.scheduleRecoveries()
			}
		}
	}()
	return nil
}

// SweepStalled tests only claimed, actively working, current generations.
// It never interprets a request start as activity, and it never fences while
// any tool response is in flight. The clock can be injected for deterministic
// threshold/race tests. One lock protects eligibility, fencing, and revision.
func (manager *Manager) SweepStalled() int {
	if manager == nil {
		return 0
	}
	type closing struct {
		backend Backend
		handle  Handle
	}
	var closings []closing
	manager.mu.Lock()
	if manager.closed {
		manager.mu.Unlock()
		return 0
	}
	now := manager.now().UTC()
	fenced := 0
	for _, item := range manager.entries {
		record := &item.record
		if record.State != StateWorking || record.RecoveryState != RecoveryNone ||
			!item.hasClaimedSession || record.ClaimedAt.IsZero() ||
			record.LastActivityAt.IsZero() || record.InflightToolCalls != 0 ||
			now.Sub(record.LastActivityAt) < manager.stallTimeout {
			continue
		}
		generation := record.AttemptGeneration
		if generation >= uint64(manager.maxAttempts) {
			// No more generations are authorized: revoke before terminalizing.
			backend, handle := item.backend, item.handle
			tracked := handle != nil && manager.trackOrphanLocked(item.record.ID, generation, backend, handle)
			if manager.markTerminalLocked(item, StateFailed, record.Result,
				"managed agent recovery attempts exhausted: "+stalledAttemptReason, now) == nil {
				fenced++
				if handle != nil && !tracked {
					closings = append(closings, closing{backend: backend, handle: handle})
					manager.orphanWorkers.Add(1)
				}
			}
			continue
		}
		if _, err := manager.advanceAttemptGenerationLocked(item, generation, stalledAttemptReason); err == nil {
			fenced++
		}
	}
	manager.mu.Unlock()
	manager.reapOrphans()
	// Exhausted agents have no successor: release their resources after
	// revoking authority. Overflow at the orphan ceiling cannot spawn any
	// replacement and receives bounded background disposal instead.
	for _, resource := range closings {
		go func(resource closing) {
			defer manager.orphanWorkers.Done()
			ctx, cancel := context.WithTimeout(context.Background(), manager.orphanCleanupTimeout)
			_ = resource.backend.Cancel(ctx, resource.handle)
			cancel()
			ctx, cancel = context.WithTimeout(context.Background(), manager.orphanCleanupTimeout)
			_ = resource.backend.Close(ctx, resource.handle)
			cancel()
		}(resource)
	}
	return fenced
}
