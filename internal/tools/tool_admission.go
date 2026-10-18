package tools

import (
	"context"
	"errors"
	"sort"
	"sync"
	"time"
)

const (
	defaultWorkspaceToolConcurrency = 32
	defaultWorkspaceToolQueue       = 64
	defaultGlobalToolConcurrency    = 64
	defaultGlobalToolQueue          = 256
)

var ErrWorkspaceToolSaturated = errors.New("workspace tool request capacity reached")

type toolAdmissionWaiter struct {
	ready   chan struct{}
	granted bool
}

type workspaceToolEntry struct {
	active  int
	waiters []*toolAdmissionWaiter
}

type toolAdmission struct {
	mu                sync.Mutex
	entries           map[string]*workspaceToolEntry
	concurrency       int
	queue             int
	globalConcurrency int
	globalQueue       int
	running           int
	waiting           int
	lastSelected      string
}

func newToolAdmission(concurrency, queue int) *toolAdmission {
	if concurrency <= 0 {
		concurrency = defaultWorkspaceToolConcurrency
	}
	if queue < 0 {
		queue = 0
	}
	return &toolAdmission{
		entries:           make(map[string]*workspaceToolEntry),
		concurrency:       concurrency,
		queue:             queue,
		globalConcurrency: defaultGlobalToolConcurrency,
		globalQueue:       defaultGlobalToolQueue,
	}
}

func (a *toolAdmission) acquire(ctx context.Context, scope string) (func(), time.Duration, error) {
	if scope == "" {
		scope = "_runtime"
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, 0, err
	}
	start := time.Now()
	waiter := &toolAdmissionWaiter{ready: make(chan struct{})}
	a.mu.Lock()
	entry := a.entries[scope]
	if entry == nil {
		entry = &workspaceToolEntry{}
		a.entries[scope] = entry
	}
	if entry.active+len(entry.waiters) >= a.concurrency+a.queue ||
		a.waiting >= a.globalQueue {
		if entry.active == 0 && len(entry.waiters) == 0 {
			delete(a.entries, scope)
		}
		a.mu.Unlock()
		return nil, 0, ErrWorkspaceToolSaturated
	}
	entry.waiters = append(entry.waiters, waiter)
	a.waiting++
	a.dispatchLocked()
	a.mu.Unlock()

	select {
	case <-ctx.Done():
		a.mu.Lock()
		if waiter.granted {
			a.releaseLocked(scope, entry)
		} else {
			for i, candidate := range entry.waiters {
				if candidate == waiter {
					entry.waiters = append(entry.waiters[:i], entry.waiters[i+1:]...)
					a.waiting--
					break
				}
			}
			if entry.active == 0 && len(entry.waiters) == 0 {
				delete(a.entries, scope)
			}
			a.dispatchLocked()
		}
		a.mu.Unlock()
		return nil, time.Since(start), ctx.Err()
	case <-waiter.ready:
		if err := ctx.Err(); err != nil {
			a.mu.Lock()
			a.releaseLocked(scope, entry)
			a.mu.Unlock()
			return nil, time.Since(start), err
		}
		var once sync.Once
		return func() {
			once.Do(func() {
				a.mu.Lock()
				a.releaseLocked(scope, entry)
				a.mu.Unlock()
			})
		}, time.Since(start), nil
	}
}

func (a *toolAdmission) dispatchLocked() {
	for a.running < a.globalConcurrency && a.waiting > 0 {
		keys := make([]string, 0, len(a.entries))
		for key, entry := range a.entries {
			if entry.active < a.concurrency && len(entry.waiters) != 0 {
				keys = append(keys, key)
			}
		}
		if len(keys) == 0 {
			return
		}
		sort.Strings(keys)
		index := sort.SearchStrings(keys, a.lastSelected)
		if index < len(keys) && keys[index] == a.lastSelected {
			index++
		}
		if index >= len(keys) {
			index = 0
		}
		key := keys[index]
		entry := a.entries[key]
		waiter := entry.waiters[0]
		entry.waiters = entry.waiters[1:]
		entry.active++
		a.running++
		a.waiting--
		a.lastSelected = key
		waiter.granted = true
		close(waiter.ready)
	}
}

func (a *toolAdmission) releaseLocked(scope string, entry *workspaceToolEntry) {
	entry.active--
	a.running--
	if entry.active == 0 && len(entry.waiters) == 0 {
		delete(a.entries, scope)
	}
	a.dispatchLocked()
}

func (a *toolAdmission) snapshot(scope string) (running, waiting int) {
	if scope == "" {
		scope = "_runtime"
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if entry := a.entries[scope]; entry != nil {
		return entry.active, len(entry.waiters)
	}
	return 0, 0
}

func (a *toolAdmission) globalSnapshot() (running, waiting int) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.running, a.waiting
}

func bypassToolAdmission(name string) bool {
	switch name {
	case AgentClaimToolName, AgentCompleteToolName, AgentWaitToolName, AgentCancelToolName, AgentListToolName, AgentSpawnToolName, AgentSendToolName:
		return true
	default:
		return false
	}
}
