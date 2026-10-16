package application

import (
	"context"
	"errors"
	"fmt"
	"time"

	"go.mewis.me/codemcp/internal/capability"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

// RuntimeSyncQuery is the single Go application-level read request shared by
// CLI/TUI. The runtime-control client remains the sole authenticated transport
// for a separate CLI/TUI process; in-process Telegram reads the App owner.
type RuntimeSyncQuery = runtimecontrol.SyncStatusQuery

var runtimeSyncReader = runtimecontrol.QuerySyncStatus

type RuntimeStatusSyncInput struct{ Targets []statussync.TargetID }
type RuntimeStatusSyncProvider func(context.Context, []statussync.TargetID) ([]statussync.Target, error)

// BindRuntimeStatusSyncOperations is for an in-process already-authenticated
// operator (such as Telegram). Its owner chooses permitted target visibility;
// a client never passes its own Scope or run/grant identifiers.
func BindRuntimeStatusSyncOperations(dispatcher *Dispatcher, provider RuntimeStatusSyncProvider) error {
	if dispatcher == nil || provider == nil {
		return errors.New("runtime status sync dispatcher and provider are required")
	}
	return dispatcher.Register(capability.RuntimeStatusSync, func(ctx context.Context, value any) (any, error) {
		input, ok := value.(RuntimeStatusSyncInput)
		if !ok {
			return nil, errors.New("invalid runtime sync query")
		}
		if len(input.Targets) > 100 {
			return nil, errors.New("too many requested runtime status targets")
		}
		return provider(ctx, input.Targets)
	})
}

func ReadRuntimeComponents(ctx context.Context, query RuntimeSyncQuery) (statussync.Response, error) {
	if ctx == nil {
		return statussync.Response{}, errors.New("runtime sync context is unavailable")
	}
	return runtimeSyncReader(ctx, query)
}

// WaitRuntimeComponentReady only succeeds after a *new* canonical status
// revision proves the target ready. Restart ACK, old ready and unchanged waits
// cannot be mistaken for readiness. All reads use one scoped sync route.
func WaitRuntimeComponentReady(ctx context.Context, id statussync.TargetID, baseline statussync.Response) (statussync.Target, error) {
	if ctx == nil || id == "" || baseline.RunID == "" || baseline.Cursor == "" {
		return statussync.Target{}, errors.New("invalid runtime readiness baseline")
	}
	if err := baseline.Validate(); err != nil {
		return statussync.Target{}, err
	}
	if err := ctx.Err(); err != nil {
		return statussync.Target{}, err
	}
	_, _, err := statussync.ParseTargetID(string(id))
	if err != nil {
		return statussync.Target{}, err
	}
	cursor := baseline.Cursor
	for {
		if err := ctx.Err(); err != nil {
			return statussync.Target{}, fmt.Errorf("runtime target %s readiness not confirmed: %w", id, err)
		}
		wait := 25 * time.Second
		if deadline, ok := ctx.Deadline(); ok {
			remaining := time.Until(deadline)
			if remaining <= 0 {
				return statussync.Target{}, context.DeadlineExceeded
			}
			if remaining < wait {
				wait = remaining
			}
		}
		response, err := ReadRuntimeComponents(ctx, RuntimeSyncQuery{Target: id, Since: cursor, Wait: wait})
		if err != nil {
			return statussync.Target{}, err
		}
		if response.RunID != baseline.RunID {
			return statussync.Target{}, errors.New("runtime run changed during readiness verification")
		}
		if response.Cursor == "" {
			return statussync.Target{}, errors.New("runtime status cursor unavailable")
		}
		if response.Revision > baseline.Revision || response.ResyncRequired {
			for _, target := range response.Targets {
				if target.ID != id {
					continue
				}
				if target.Ready && target.Phase == statussync.PhaseReady && target.Health == statussync.HealthHealthy && !target.Stale {
					return target, nil
				}
				if target.Phase == statussync.PhaseFailed || target.Health == statussync.HealthUnhealthy || target.Health == statussync.HealthDisabled || target.Health == statussync.HealthUnsupported {
					return statussync.Target{}, fmt.Errorf("runtime target %s did not recover: %s", id, target.Health)
				}
			}
			for _, removed := range response.Removed {
				if removed == id {
					return statussync.Target{}, errors.New("runtime target disappeared during recovery")
				}
			}
		}
		cursor = response.Cursor
	}
}

// Legacy name lookup is a presentation mapping, not action authorization:
// RestartRuntimeService still owns mutation and verifies the service name.
func RuntimeServiceTarget(name string) (statussync.TargetID, error) {
	if name == "" {
		return "", errors.New("service name is required")
	}
	if _, _, err := statussync.ParseTargetID(name); err == nil {
		return statussync.TargetID(name), nil
	}
	return statussync.MakeTargetID(statussync.KindService, name)
}
