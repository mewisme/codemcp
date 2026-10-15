package backgrounddelivery

import (
	"errors"
	"time"

	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
)

// reconcileRecoveredRegistrations correlates retained owner bindings with
// runtime-local process authority. In-flight processes from the previous
// runtime cannot be presumed successful if the process manager no longer
// knows them; publish an explicit interrupted delivery for that same owner.
// Failed reconciliation persistence prevents starting a broker whose disk
// state disagrees with the materialized delivery.
func (b *Broker) reconcileRecoveredRegistrations(now time.Time) error {
	if b == nil || b.processes == nil || len(b.registrations) == 0 {
		return nil
	}
	updated := false
	for processID, registration := range b.registrations {
		event, resolved := b.recoveredTerminal(registration, now)
		if !resolved {
			continue
		}
		b.materializeLocked(registration, event, now)
		delete(b.registrations, processID)
		delete(b.registeredAt, processID)
		updated = true
	}
	if !updated {
		return nil
	}
	b.pruneLocked(now)
	if err := b.persistLocked(); err != nil {
		return err
	}
	// Delivery events from a prior runtime are reconstructed after startup;
	// the durable list itself is the replay authority. A new subscriber can
	// recover them using List/Recoverable without trusting an old client.
	return nil
}

// recoveredTerminal prefers durable execution evidence (bound by workspace
// and execution ID) over runtime-local ProcessManager state. A missing
// process and unavailable execution proof are reported as interrupted, never
// as an inferred successful exit.
func (b *Broker) recoveredTerminal(registration Registration, now time.Time) (shellruntime.BackgroundWorkTerminalEvent, bool) {
	if b == nil || b.processes == nil {
		return shellruntime.BackgroundWorkTerminalEvent{}, false
	}
	processes, err := b.processes.Status(registration.WorkspaceID, registration.ProcessID)
	if err != nil {
		return shellruntime.BackgroundWorkTerminalEvent{}, false
	}
	if len(processes) == 1 && processes[0].Running &&
		(registration.ExecutionID == "" || processes[0].ExecutionID == registration.ExecutionID) {
		return shellruntime.BackgroundWorkTerminalEvent{}, false
	}
	event := shellruntime.BackgroundWorkTerminalEvent{
		WorkspaceID: registration.WorkspaceID,
		ProcessID:   registration.ProcessID, ExecutionID: registration.ExecutionID,
		Status:     shellruntime.ExecutionStatusInterrupted,
		Reason:     shellruntime.BackgroundTerminalShutdown,
		FinishedAt: now.Format(time.RFC3339Nano),
	}
	if len(processes) == 1 && !processes[0].Running &&
		(registration.ExecutionID == "" || processes[0].ExecutionID == registration.ExecutionID) {
		process := processes[0]
		event.StartedAt = process.StartedAt
		event.ExecutionID = firstNonEmpty(process.ExecutionID, registration.ExecutionID)
		event.ExitCode = cloneInt(process.ExitCode)
		event.Signal = cloneString(process.Signal)
		if process.ExitCode != nil && *process.ExitCode == 0 && process.Signal == nil {
			event.Status = shellruntime.ExecutionStatusSuccess
			event.Reason = shellruntime.BackgroundTerminalExit
		} else {
			event.Status = shellruntime.ExecutionStatusFailed
			event.Reason = shellruntime.BackgroundTerminalFailure
		}
	}
	if registration.ExecutionID != "" {
		if snapshot, err := b.processes.ExecutionSnapshot(registration.WorkspaceID, registration.ExecutionID); err == nil {
			execution := snapshot.Execution
			if execution.ID == registration.ExecutionID && execution.WorkspaceID == registration.WorkspaceID {
				event.StartedAt = firstNonEmpty(execution.StartedAt, event.StartedAt)
				event.FinishedAt = firstNonEmpty(execution.FinishedAt, event.FinishedAt)
				event.ExitCode = cloneInt(execution.ExitCode)
				event.TimedOut = execution.TimedOut
				switch execution.Status {
				case shellruntime.ExecutionStatusSuccess:
					event.Status, event.Reason = shellruntime.ExecutionStatusSuccess, shellruntime.BackgroundTerminalExit
				case shellruntime.ExecutionStatusFailed:
					event.Status, event.Reason = shellruntime.ExecutionStatusFailed, shellruntime.BackgroundTerminalFailure
				case shellruntime.ExecutionStatusCancelled:
					event.Status, event.Reason = shellruntime.ExecutionStatusCancelled, shellruntime.BackgroundTerminalShutdown
				case shellruntime.ExecutionStatusTimedOut:
					event.Status, event.Reason = shellruntime.ExecutionStatusTimedOut, shellruntime.BackgroundTerminalTimeout
				case shellruntime.ExecutionStatusInterrupted, shellruntime.ExecutionStatusRunning:
					event.Status, event.Reason = shellruntime.ExecutionStatusInterrupted, shellruntime.BackgroundTerminalShutdown
				}
			}
		}
	}
	return event, true
}

// When a process terminal stream overflowed, replay is bounded. Reconcile
// every still-registered process against runtime and persisted execution
// authority; never resubscribe and silently discard the gap.
func (b *Broker) reconcileUnobservedTerminals() {
	b.mu.Lock()
	registrations := make([]Registration, 0, len(b.registrations))
	for _, registration := range b.registrations {
		registrations = append(registrations, registration)
	}
	b.mu.Unlock()
	now := time.Now().UTC()
	for _, registration := range registrations {
		if event, resolved := b.recoveredTerminal(registration, now); resolved {
			b.acceptTerminalEvent(event)
		}
	}
}

// acceptTerminalEvent does not silently discard disk failures from the
// process-manager subscription. It reserves bounded retry state, independent
// from the terminal event's owner-scoped durable registration.
func (b *Broker) acceptTerminalEvent(event shellruntime.BackgroundWorkTerminalEvent) {
	if err := b.ApplyTerminal(event); err != nil {
		if errors.Is(err, ErrUnauthorized) {
			return
		}
		b.mu.Lock()
		defer b.mu.Unlock()
		if _, alreadyQueued := b.terminalRetries[event.ProcessID]; alreadyQueued {
			return
		}
		// Every transient persistence failure has a live, durably recorded
		// registration. Match its admission budget so a burst of distinct
		// terminals cannot overflow the retry queue before the registration
		// ceiling is reached.
		if len(b.terminalRetries) >= defaultMaxRegistrations {
			b.terminalRetryOverflow++
			return
		}
		b.terminalRetries[event.ProcessID] = terminalRetry{
			event: cloneTerminal(event),
			next:  time.Now().Add(defaultTerminalRetryInterval),
		}
	}
}

func (b *Broker) retryTerminalEvents(now time.Time) {
	type scheduled struct {
		processID string
		event     shellruntime.BackgroundWorkTerminalEvent
	}
	b.mu.Lock()
	due := make([]scheduled, 0, len(b.terminalRetries))
	for processID, item := range b.terminalRetries {
		if now.Before(item.next) {
			continue
		}
		item.attempts++
		b.terminalRetryAttempts++
		backoff := defaultTerminalRetryInterval
		for n := 1; n < item.attempts && backoff < defaultMaxTerminalRetryBackoff; n++ {
			backoff = min(backoff*2, defaultMaxTerminalRetryBackoff)
		}
		item.next = now.Add(backoff)
		b.terminalRetries[processID] = item
		due = append(due, scheduled{processID: processID, event: cloneTerminal(item.event)})
	}
	b.mu.Unlock()
	for _, item := range due {
		if err := b.ApplyTerminal(item.event); err == nil {
			b.mu.Lock()
			delete(b.terminalRetries, item.processID)
			b.mu.Unlock()
		}
	}
}
