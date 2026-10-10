package agent

import "time"

const (
	unclaimedStallReason = "managed agent did not complete its claim before the claim timeout"
	providerGraceReason  = "managed agent provider remained busy beyond the bounded no-tool-response grace period"
)

func (manager *Manager) unclaimedDeadlineReachedLocked(record *Record, now time.Time) bool {
	return record != nil && !record.AttemptStartedAt.IsZero() &&
		now.Sub(record.AttemptStartedAt) >= manager.unclaimedTimeout
}

// ObserveBackendLiveness records trusted provider evidence without changing
// MCP last_activity_at. Only a backend which owns the current generation may
// publish these observations; neither child MCP arguments nor the parent
// prompt can supply them. Merely having a browser tab alive is not evidence.
//
// A provider reporting busy on an unchanged DOM is not proof of progress:
// the watchdog applies an independent hard grace ceiling.
func (manager *Manager) ObserveBackendLiveness(id ID, generation uint64, busy, progressed bool) {
	if manager == nil || generation == 0 {
		return
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	item := manager.entries[id]
	if manager.closed || item == nil || item.record.State != StateWorking ||
		item.record.RecoveryState != RecoveryNone ||
		item.record.AttemptGeneration != generation {
		return
	}
	now := manager.now().UTC()
	previous := item.record.ProviderActive
	item.record.ProviderActive = busy
	item.record.ProviderObservedAt = now
	if busy && progressed {
		item.record.ProviderProgressAt = now
	}
	// Publish state changes, not every high-frequency browser poll.
	if busy != previous {
		item.changedLocked(now)
	}
}

// ObserveBackendTitle accepts presentation text only from the backend that
// owns the current attempt. Browser content cannot select an agent identity
// or write across recovery generations.
func (manager *Manager) ObserveBackendTitle(id ID, generation uint64, title string) {
	if manager == nil || generation == 0 {
		return
	}
	title = NormalizeTitle(title)
	if title == "" {
		return
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	item := manager.entries[id]
	if manager.closed || item == nil || item.record.State.Terminal() ||
		item.record.RecoveryState != RecoveryNone ||
		item.record.AttemptGeneration != generation ||
		item.record.Backend != BackendID("chatgpt-web") ||
		item.record.Title == title {
		return
	}
	item.record.Title = title
	item.changedLocked(manager.now().UTC())
}

// stallReasonLocked is only called while holding Manager.mu. A claimed agent
// is protected by in-flight tool calls, or by fresh, bounded provider busy
// observations. An unclaimed agent must not hold capacity forever, even when
// the browser is still visibly generating: the one-time claim token expires.
func (manager *Manager) stallReasonLocked(record *Record, now time.Time) string {
	if record == nil || record.RecoveryState != RecoveryNone ||
		(record.State != StateWorking &&
			!(record.State == StateIdle && record.ClaimedAt.IsZero())) {
		return ""
	}
	if record.ClaimedAt.IsZero() {
		if manager.unclaimedDeadlineReachedLocked(record, now) {
			return unclaimedStallReason
		}
		return ""
	}
	if record.InflightToolCalls != 0 || record.LastActivityAt.IsZero() ||
		now.Sub(record.LastActivityAt) < manager.stallTimeout {
		return ""
	}
	if record.ProviderActive && !record.ProviderObservedAt.IsZero() &&
		now.Sub(record.ProviderObservedAt) <= manager.providerEvidenceTTL &&
		now.Sub(record.ProviderObservedAt) >= 0 {
		if now.Sub(record.LastActivityAt) < manager.providerGraceTimeout {
			return ""
		}
		return providerGraceReason
	}
	return stalledAttemptReason
}
