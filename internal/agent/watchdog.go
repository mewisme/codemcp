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
	maintenance := manager.watchdogMaintenance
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
				// Idle and completion-pending children must expire even when no
				// parent is polling agent_wait.
				manager.SweepExpired(context.Background())
				manager.reapOrphans()
				manager.scheduleRecoveries()
				if maintenance != nil {
					maintenance()
				}
			}
		}
	}()
	return nil
}

// SweepStalled detects both unclaimed generations that missed their claim
// deadline (including idle browser turns) and claimed working generations
// missing completed tool responses. Fresh, bounded provider observations can
// protect legitimate long-running model turns, but never an unclaimed child
// or an indefinitely frozen provider. One lock serializes eligibility,
// fencing, completion, cancellation, and revision publication.
func (manager *Manager) SweepStalled() int {
	if manager == nil {
		return 0
	}
	var closings []cleanupJob
	manager.mu.Lock()
	if manager.closed {
		manager.mu.Unlock()
		return 0
	}
	now := manager.now().UTC()
	fenced := 0
	for _, item := range manager.entries {
		record := &item.record
		reason := manager.stallReasonLocked(record, now)
		if reason == "" && !item.hasClaimedSession &&
			record.RecoveryState == RecoveryNone &&
			(record.State == StateWorking || record.State == StateIdle) &&
			!item.unclaimedFinalAt.IsZero() &&
			now.Sub(item.unclaimedFinalAt) >= UnclaimedFinalGrace {
			reason = unclaimedFinalReason
		}
		if reason == "" {
			continue
		}
		if job, ok := manager.fenceStalledAttemptLocked(item, reason, now); ok {
			fenced++
			if job.handle != nil {
				closings = append(closings, job)
			}
		}
	}
	manager.mu.Unlock()
	manager.reapOrphans()
	// Exhausted agents have no successor: release their resources after
	// revoking authority. Overflow at the orphan ceiling cannot spawn any
	// replacement and receives bounded background disposal instead.
	for _, resource := range closings {
		manager.launchCleanup(resource)
	}
	return fenced
}

// fenceStalledAttemptLocked removes claim authority before any physical
// cancellation. It is shared by timeout sweeps and trusted backend-final
// observations, so simultaneous signals cannot create duplicate retries.
func (manager *Manager) fenceStalledAttemptLocked(item *entry, reason string, now time.Time) (cleanupJob, bool) {
	generation := item.record.AttemptGeneration
	if generation < uint64(manager.maxAttempts) {
		_, err := manager.advanceAttemptGenerationLocked(item, generation, reason)
		return cleanupJob{}, err == nil
	}
	backend, handle := item.backend, item.handle
	tracked := handle != nil && manager.trackOrphanLocked(item.record.ID, generation, backend, handle)
	if err := manager.markTerminalLocked(item, StateFailed, item.record.Result,
		"managed agent recovery attempts exhausted: "+reason, now); err != nil {
		return cleanupJob{}, false
	}
	if handle != nil && !tracked {
		return manager.registerCleanupLocked(cleanupJob{
			id: item.record.ID, backend: backend, handle: handle, cancelFirst: true,
		}), true
	}
	return cleanupJob{}, true
}
