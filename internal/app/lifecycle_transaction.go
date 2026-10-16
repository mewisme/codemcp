package app

import (
	"context"
	"errors"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/mcp"
)

// A single lane fences runtime lifecycle transactions, including CLI-initiated
// calls and direct Go callers. No shared state mutex is held across owner I/O.
// Do not acquire this lane recursively or from a child worker started inside
// the transaction. The serve-side listener transaction takes its own gate
// first, and enters the App lane second, always in this order.
type lifecyclePhase uint8

const (
	lifecycleIdle lifecyclePhase = iota
	lifecycleStarting
	lifecycleReady
	lifecycleStopping
	lifecycleFailed
	lifecycleStopped
)

func (a *App) enterLifecycle(ctx context.Context) (func(), error) {
	if a == nil {
		return nil, errors.New("runtime is unavailable")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	a.lifecycleTurnOnce.Do(func() {
		a.lifecycleTurn = make(chan struct{}, 1)
		a.lifecycleTurn <- struct{}{}
	})
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-a.lifecycleTurn:
	}
	if err := ctx.Err(); err != nil {
		a.lifecycleTurn <- struct{}{}
		return nil, err
	}
	return func() { a.lifecycleTurn <- struct{}{} }, nil
}

// A generation changes on every committed start/stop boundary, not on a
// request ACK. An owner restart is fenced to its current running generation.
func (a *App) lifecycleSnapshot() (lifecyclePhase, uint64, context.Context) {
	a.lifecycleStateMu.RLock()
	defer a.lifecycleStateMu.RUnlock()
	return a.lifecyclePhase, a.lifecycleGeneration, a.runtimeCtx
}

func (a *App) transitionLifecycle(phase lifecyclePhase, ctx context.Context) uint64 {
	a.lifecycleStateMu.Lock()
	a.lifecycleGeneration++
	a.lifecyclePhase = phase
	a.runtimeCtx = ctx
	a.running = phase == lifecycleReady
	generation := a.lifecycleGeneration
	a.lifecycleStateMu.Unlock()
	// Existing bounded activity subscriptions carry only an invalidation hint.
	// Publication follows the authoritative state commit, never the reverse.
	a.publishComponentStatusActivity("runtime.lifecycle", "")
	return generation
}

func (a *App) installGenerationCancel(cancel context.CancelFunc) {
	a.lifecycleStateMu.Lock()
	a.lifecycleCancel = cancel
	a.lifecycleStateMu.Unlock()
}

func (a *App) cancelAndDrainGeneration() error {
	a.lifecycleStateMu.Lock()
	cancel := a.lifecycleCancel
	a.lifecycleCancel = nil
	a.lifecycleStateMu.Unlock()
	if cancel != nil {
		cancel()
	}
	finished := make(chan struct{})
	go func() {
		a.lifecycleWorkers.Wait()
		close(finished)
	}()
	select {
	case <-finished:
		return nil
	case <-time.After(5 * time.Second):
		return errors.New("runtime startup workers did not drain before shutdown")
	}
}

func (a *App) launchGenerationWorker(run func()) {
	a.lifecycleWorkers.Add(1)
	go func() {
		defer a.lifecycleWorkers.Done()
		run()
	}()
}

func (a *App) runtimeRunning() bool {
	a.lifecycleStateMu.RLock()
	defer a.lifecycleStateMu.RUnlock()
	return a.running
}

func (a *App) mcpSnapshot() *mcp.HTTPRuntime {
	if a == nil {
		return nil
	}
	a.lifecycleStateMu.RLock()
	defer a.lifecycleStateMu.RUnlock()
	return a.MCP
}

// Target gates are fixed-size to avoid unbounded lock allocation for arbitrary
// selector strings. The lifecycle lane excludes Stop/Reload globally; the
// target stripe independently fences a particular disruptive service action.
func (a *App) targetLifecycleGate(name string) *sync.Mutex {
	hash := uint32(2166136261)
	for i := 0; i < len(name); i++ {
		hash ^= uint32(name[i])
		hash *= 16777619
	}
	return &a.targetLifecycleGates[hash%uint32(len(a.targetLifecycleGates))]
}
