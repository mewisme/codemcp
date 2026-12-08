package app

import (
	"context"
	"errors"
	"sync"

	"go.mewis.me/codemcp/internal/runtime/statussync"
)

// AttachStatusHub prepares the shared run-scoped Go status authority for the
// runtime-control adapter (Phase 7). It is NOT a new endpoint or global cache:
// the caller owns the lifetime and must keep precisely one attachment per run.
// Subscribe BEFORE the initial snapshot so no committed owner transition is
// lost between startup reconciliation and event observation.
func (a *App) AttachStatusHub(ctx context.Context, runID string) (*statussync.Hub, func(), error) {
	if a == nil || a.Activity == nil {
		return nil, nil, errors.New("runtime activity source unavailable")
	}
	if ctx == nil {
		return nil, nil, errors.New("status hub requires a lifecycle context")
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	a.statusHubMu.Lock()
	if a.statusHub != nil || a.statusHubAttaching {
		a.statusHubMu.Unlock()
		return nil, nil, errors.New("runtime already owns a status hub")
	}
	a.statusHubAttaching = true
	a.statusHubMu.Unlock()
	defer func() { a.statusHubMu.Lock(); a.statusHubAttaching = false; a.statusHubMu.Unlock() }()
	hub, err := statussync.NewHub(runID, statussync.HubOptions{
		Read: func(ctx context.Context) ([]statussync.BoundTarget, error) {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			return a.componentStatusCandidates(runID)
		},
	})
	if err != nil {
		return nil, nil, err
	}
	sub, _ := a.Activity.SubscribeDetailed(0)
	owners := a.subscribeStatusOwners()
	if err := hub.Refresh(ctx); err != nil {
		a.Activity.UnsubscribeDetailed(sub)
		owners.close()
		hub.Close()
		return nil, nil, err
	}
	workerCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	wake := make(chan struct{}, 1)
	var ownerWait sync.WaitGroup
	a.watchStatusOwners(workerCtx, hub, owners, wake, &ownerWait)
	var once sync.Once
	go func() {
		defer close(done)
		defer a.Activity.UnsubscribeDetailed(sub)
		for {
			select {
			case <-workerCtx.Done():
				return
			case <-wake:
				_ = hub.Refresh(workerCtx)
			case _, open := <-sub.Overflow:
				if !open {
					return
				}
				// A lost event requires a complete fresh owner snapshot. Never
				// acknowledge overflow before a successful reconciliation.
				if hub.Refresh(workerCtx) == nil {
					a.Activity.AcknowledgeOverflow(sub)
				}
			case ev, open := <-sub.Events:
				if !open {
					return
				}
				if hint := ComponentInvalidationForActivity(ev); len(hint.Targets) > 0 || hint.RefreshCatalog {
					// Domain event mappers only emit an ID; the hub must always
					// observe committed owner state again, never cache event data.
					_ = hub.Refresh(workerCtx)
				}
			}
		}
	}()
	a.statusHubMu.Lock()
	a.statusHub = hub
	a.componentActionMu.Lock()
	a.componentActionRun = runID
	a.componentActionLedger = newComponentActionLedger()
	a.componentActionMu.Unlock()
	a.statusHubMu.Unlock()
	// The first snapshot predates the action ledger, so permissions it could
	// not project are republished once the run owns action authority.
	select {
	case wake <- struct{}{}:
	default:
	}
	stop := func() {
		once.Do(func() {
			cancel()
			<-done
			ownerWait.Wait()
			owners.close()
			hub.Close()
			a.statusHubMu.Lock()
			a.componentActionMu.Lock()
			if a.componentActionRun == runID {
				a.componentActionRun = ""
				a.componentActionLedger = nil
			}
			a.componentActionMu.Unlock()
			if a.statusHub == hub {
				a.statusHub = nil
			}
			a.statusHubMu.Unlock()
		})
	}
	return hub, stop, nil
}
