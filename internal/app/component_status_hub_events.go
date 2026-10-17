package app

import (
	"context"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/approval"
	agentcompletion "go.mewis.me/codemcp/internal/history/completion"
	"go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/runtime/statussync"
	"go.mewis.me/codemcp/internal/sequence"
)

type statusOwnerSubscriptions struct {
	agent      *agent.EventSubscription
	approval   *approval.EventSubscription
	execution  *shell.ExecutionFeedSubscription
	process    *shell.BackgroundWorkTerminalSubscription
	completion *agentcompletion.EventSubscription
	release    []func()
}

func (a *App) subscribeStatusOwners() statusOwnerSubscriptions {
	var subs statusOwnerSubscriptions
	if a == nil || a.Tools == nil {
		return subs
	}
	if owner := a.Tools.Agents; owner != nil {
		subs.agent, _ = owner.SubscribeEventsSnapshot("", 0)
		subs.release = append(subs.release, subs.agent.Close)
	}
	if owner := a.Tools.Approvals; owner != nil {
		stream := owner.Events()
		subs.approval = stream.Subscribe()
		subs.release = append(subs.release, func() { stream.Unsubscribe(subs.approval) })
	}
	if owner := a.Tools.Executions; owner != nil {
		subs.execution, _ = owner.SubscribeFeed("")
		subs.release = append(subs.release, func() { owner.UnsubscribeFeed(subs.execution) })
	}
	if owner := a.Tools.Processes; owner != nil {
		subs.process = owner.SubscribeTerminal()
		subs.release = append(subs.release, func() { owner.UnsubscribeTerminal(subs.process) })
	}
	if owner := a.Tools.Completions; owner != nil {
		subs.completion, _ = owner.SubscribeSnapshot(0)
		subs.release = append(subs.release, func() { owner.Unsubscribe(subs.completion) })
	}
	return subs
}

func (subs statusOwnerSubscriptions) close() {
	for _, release := range subs.release {
		release()
	}
}

func statusOwnerWake(wake chan<- struct{}) {
	select {
	case wake <- struct{}{}:
	default:
	}
}

func watchStatusOwner[T any](
	ctx context.Context,
	sub *sequence.Subscription[T],
	eligible func(T) bool,
	wake chan<- struct{},
	refresh func(context.Context) error,
	acknowledge func(),
	wait *sync.WaitGroup,
) {
	if sub == nil {
		return
	}
	wait.Add(1)
	go func() {
		defer wait.Done()
		for {
			select {
			case <-ctx.Done():
				return
			case event, open := <-sub.Events:
				if !open {
					return
				}
				if eligible(event) {
					statusOwnerWake(wake)
				}
			case _, open := <-sub.Overflow:
				if !open {
					return
				}
				for {
					if err := refresh(ctx); err == nil {
						if acknowledge != nil {
							acknowledge()
						}
						break
					}
					timer := time.NewTimer(time.Second)
					select {
					case <-ctx.Done():
						timer.Stop()
						return
					case <-timer.C:
					}
				}
			}
		}
	}()
}

func (a *App) watchStatusOwners(ctx context.Context, hub *statussync.Hub, subs statusOwnerSubscriptions, wake chan<- struct{}, wait *sync.WaitGroup) {
	relevant := func(hint ComponentInvalidation) bool { return hint.RefreshCatalog || len(hint.Targets) > 0 }
	if a.Tools == nil {
		return
	}
	watchStatusOwner(ctx, subs.agent, func(value agent.Event) bool {
		return relevant(ComponentInvalidationForAgentEvent(value))
	}, wake, hub.Refresh, func() { a.Tools.Agents.AcknowledgeEventOverflow(subs.agent) }, wait)
	if subs.approval != nil {
		stream := a.Tools.Approvals.Events()
		watchStatusOwner(ctx, subs.approval, func(value approval.Event) bool {
			return relevant(ComponentInvalidationForApprovalEvent(value))
		}, wake, hub.Refresh, func() { stream.AcknowledgeOverflow(subs.approval) }, wait)
	}
	watchStatusOwner(ctx, subs.execution, func(value shell.ExecutionFeedEvent) bool {
		return relevant(ComponentInvalidationForExecutionEvent(value))
	}, wake, hub.Refresh, func() { a.Tools.Executions.AcknowledgeFeedOverflow(subs.execution) }, wait)
	watchStatusOwner(ctx, subs.process, func(value shell.BackgroundWorkTerminalEvent) bool {
		return relevant(ComponentInvalidationForProcessTerminal(value))
	}, wake, hub.Refresh, func() { a.Tools.Processes.AcknowledgeTerminalOverflow(subs.process) }, wait)
	if subs.completion != nil {
		watchStatusOwner(ctx, subs.completion, func(agentcompletion.Event) bool { return true },
			wake, hub.Refresh, func() { a.Tools.Completions.AcknowledgeOverflow(subs.completion) }, wait)
	}
}
