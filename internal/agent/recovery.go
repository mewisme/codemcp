package agent

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// scheduleRecoveries starts at most one replacement worker for each fenced
// agent. Each worker is owned by AgentManager and joined at shutdown.
func (manager *Manager) scheduleRecoveries() {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.closed {
		return
	}
	for id, item := range manager.entries {
		if item.record.State != StateWorking || item.record.RecoveryState != RecoveryFencing || item.recoveryActive {
			continue
		}
		ctx, cancel := context.WithCancel(context.Background())
		item.recoveryActive = true
		item.recoveryCancel = cancel
		oldHandle := item.handle
		item.handle = nil
		manager.recoveryWorkers.Add(1)
		go manager.runRecovery(ctx, id, item, item.record.AttemptGeneration, oldHandle)
	}
}

func (manager *Manager) retryDelay(generation uint64) time.Duration {
	delay := manager.retryBackoff
	for attempt := uint64(2); attempt < generation; attempt++ {
		if delay >= manager.maxRetryBackoff/2 {
			return manager.maxRetryBackoff
		}
		delay *= 2
	}
	if delay > manager.maxRetryBackoff {
		return manager.maxRetryBackoff
	}
	return delay
}

func (manager *Manager) recoveryCurrentLocked(id ID, expected *entry, generation uint64) bool {
	return !manager.closed && expected != nil && manager.entries[id] == expected &&
		!expected.record.State.Terminal() && expected.record.State == StateWorking &&
		expected.record.AttemptGeneration == generation && expected.recoveryActive
}

// runRecovery waits for the previous resource to be released before acquiring
// another one with the current backend's legacy AgentID-scoped resource key.
// Isolating physical attempt resources and making cleanup asynchronous are
// separate provider-lifecycle concerns.
func (manager *Manager) runRecovery(ctx context.Context, id ID, item *entry, generation uint64, oldHandle Handle) {
	defer manager.recoveryWorkers.Done()
	defer func() {
		manager.mu.Lock()
		if manager.entries[id] == item {
			item.recoveryActive = false
			item.recoveryCancel = nil
		}
		manager.mu.Unlock()
	}()
	defer func() {
		manager.mu.RLock()
		cancel := item.recoveryCancel
		manager.mu.RUnlock()
		if cancel != nil {
			cancel()
		}
	}()

	if oldHandle != nil {
		// Cancellation is best effort, but Close must succeed before reusing a
		// legacy backend lease name. No mutation occurs under Manager.mu.
		cleanupCtx, cleanupCancel := context.WithTimeout(ctx, 20*time.Second)
		_ = item.backend.Cancel(cleanupCtx, oldHandle)
		var cleanupErr error
		if closer, ok := item.backend.(RetryBackendCloser); ok {
			cleanupErr = closer.CloseForRetry(cleanupCtx, oldHandle)
		} else {
			cleanupErr = item.backend.Close(cleanupCtx, oldHandle)
		}
		cleanupCancel()
		if cleanupErr != nil {
			manager.failRecovery(id, item, generation, fmt.Errorf("close stale backend attempt: %w", cleanupErr))
			return
		}
	}
	for {
		if ctx.Err() != nil {
			return
		}
		manager.mu.Lock()
		if !manager.recoveryCurrentLocked(id, item, generation) {
			manager.mu.Unlock()
			return
		}
		item.record.RecoveryState = RecoveryBackoff
		item.changedLocked(manager.now())
		manager.mu.Unlock()

		timer := time.NewTimer(manager.retryDelay(generation))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		manager.mu.Lock()
		if ctx.Err() != nil || !manager.recoveryCurrentLocked(id, item, generation) ||
			item.record.RecoveryState != RecoveryBackoff {
			manager.mu.Unlock()
			return
		}
		item.record.RecoveryState = RecoverySpawning
		item.changedLocked(manager.now())
		request := BackendSpawnRequest{
			AgentID: id, AttemptGeneration: generation,
			WorkspaceID: item.originalSpawn.WorkspaceID,
			Prompt:      item.originalSpawn.Prompt, Model: item.originalSpawn.Model,
			ParentID: item.record.ParentID, Depth: item.record.Depth,
			Continuation: continuationContextLocked(item),
		}
		backend := item.backend
		manager.mu.Unlock()

		handle, spawnErr := backend.Spawn(ctx, request)
		if spawnErr == nil && handle == nil {
			spawnErr = errors.New("managed agent backend returned nil replacement handle")
		}
		manager.mu.Lock()
		valid := ctx.Err() == nil && manager.recoveryCurrentLocked(id, item, generation) &&
			item.record.RecoveryState == RecoverySpawning
		if valid && spawnErr == nil {
			item.handle = handle
			item.record.RecoveryState = RecoveryNone
			item.record.RecoveryReason = ""
			item.changedLocked(manager.now())
			manager.mu.Unlock()
			return
		}
		manager.mu.Unlock()
		if handle != nil {
			_ = backend.Cancel(ctx, handle)
			if err := backend.Close(ctx, handle); err != nil {
				manager.failRecovery(id, item, generation, fmt.Errorf("close failed replacement attempt: %w", err))
				return
			}
		}
		if !valid {
			return
		}
		manager.mu.Lock()
		if !manager.recoveryCurrentLocked(id, item, generation) ||
			item.record.RecoveryState != RecoverySpawning {
			manager.mu.Unlock()
			return
		}
		// A backend may have returned an error after the new child claimed.
		// Revoke that binding before advancing, just like a watchdog fence.
		manager.revokeClaimAndBindingLocked(item)
		item.hasClaimedSession = false
		item.claimedSession = [32]byte{}
		reason := recoveryFailureText(generation, spawnErr)
		if generation >= uint64(manager.maxAttempts) {
			_ = manager.markTerminalLocked(item, StateFailed, "", "managed agent retry attempts exhausted: "+reason, manager.now())
			manager.mu.Unlock()
			return
		}
		item.record.AttemptGeneration++
		generation = item.record.AttemptGeneration
		item.record.ClaimedAt = time.Time{}
		item.record.LastActivityAt = time.Time{}
		item.record.InflightToolCalls = 0
		item.record.RecoveryReason = reason
		item.changedLocked(manager.now())
		manager.mu.Unlock()
	}
}

func (manager *Manager) failRecovery(id ID, item *entry, generation uint64, cause error) {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.recoveryCurrentLocked(id, item, generation) {
		_ = manager.markTerminalLocked(item, StateFailed, "", recoveryFailureText(generation, cause), manager.now())
	}
}
