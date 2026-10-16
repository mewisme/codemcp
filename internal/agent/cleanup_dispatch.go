package agent

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// cleanupJob owns a physical handle after its logical agent is fenced.
// Registration occurs while Manager.mu is held, before the transition can
// race another terminal caller or runtime shutdown.
type cleanupJob struct {
	id          ID
	backend     Backend
	handle      Handle
	cancelFirst bool
	grace       time.Duration
	tracked     bool
}

func (manager *Manager) registerCleanupLocked(job cleanupJob) cleanupJob {
	if job.handle != nil {
		manager.cleanupOutstanding.Add(1)
		if !manager.cleanupJoinStarted {
			manager.terminalCleanupWorkers.Add(1)
			job.tracked = true
		}
	}
	return job
}

// launchCleanup never executes an external backend callback on the caller's
// goroutine. Even providers that ignore cancellation can occupy at most
// DefaultCleanupWorkers execution slots. All waiting jobs also have a hard
// manager-wide admission ceiling: Spawn refuses new physical attempts once
// outstanding cleanup plus live attempts reaches MaxParallelLimit.
func (manager *Manager) launchCleanup(job cleanupJob) {
	if job.handle == nil {
		return
	}
	go func() {
		if job.tracked {
			defer manager.terminalCleanupWorkers.Done()
		}
		defer manager.cleanupOutstanding.Add(-1)
		if job.grace > 0 {
			time.Sleep(job.grace)
		}
		manager.cleanupSlots <- struct{}{}
		defer func() { <-manager.cleanupSlots }()

		var failure error
		if job.cancelFirst {
			ctx, cancel := context.WithTimeout(context.Background(), manager.orphanCleanupTimeout)
			if err := job.backend.Cancel(ctx, job.handle); err != nil {
				failure = errors.Join(failure, fmt.Errorf("backend cancel: %w", err))
			}
			cancel()
		}
		ctx, cancel := context.WithTimeout(context.Background(), manager.orphanCleanupTimeout)
		closeErr := job.backend.Close(ctx, job.handle)
		if closeErr != nil {
			failure = errors.Join(failure, fmt.Errorf("backend close: %w", closeErr))
		}
		cancel()
		if failure != nil {
			manager.annotateTerminalError(job.id, failure)
			manager.mu.Lock()
			if manager.cleanupFailure == nil {
				manager.cleanupFailure = fmt.Errorf("managed agent physical cleanup: %w", failure)
			}
			manager.mu.Unlock()
		}
		if closeErr != nil {
			// Terminal state must remain final, but failed physical close is
			// retryable. Keep the orphan in a separately bounded safety budget;
			// never reattach its stale claim authority or restore logical capacity.
			manager.mu.Lock()
			if !manager.closed && len(manager.orphans) < manager.maxOrphans {
				manager.terminalRetrySequence++
				key := fmt.Sprintf("%s.terminal-cleanup.%d", job.id, manager.terminalRetrySequence)
				manager.orphans[key] = &orphanAttempt{
					id: job.id, backend: job.backend, handle: job.handle,
					nextAttempt: manager.now().Add(manager.orphanRetryInterval),
					lastError:   BoundError(closeErr),
				}
			}
			manager.mu.Unlock()
		}
	}()
}

func (manager *Manager) waitTerminalCleanup(ctx context.Context) error {
	done := make(chan struct{})
	go func() {
		manager.terminalCleanupWorkers.Wait()
		close(done)
	}()
	if err := waitShutdownChannel(ctx, done, manager.orphanCleanupTimeout); err != nil {
		return fmt.Errorf("managed agent cleanup remains pending (%d handles): %w",
			manager.cleanupOutstanding.Load(), err)
	}
	manager.mu.RLock()
	err := manager.cleanupFailure
	manager.mu.RUnlock()
	return err
}
