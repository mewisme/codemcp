package cli

import (
	"context"
	"encoding/json"
	"errors"

	"go.mewis.me/codemcp/internal/app"
	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/runtime/desktoptransport"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

// componentActionOwner is the narrow App surface used by the Desktop adapter.
type componentActionOwner interface {
	ReadComponentStatuses(statussync.Scope, string, string, []statussync.TargetID) ([]statussync.Target, error)
	ExecuteComponentAction(context.Context, statussync.Scope, app.ComponentActionRequest, app.ComponentActionAuthorizer) (app.ComponentOperation, error)
}

// desktopComponentAction binds the authenticated Desktop request to the
// existing component action ledger. Run, operator and approval request ID come
// from the transport binding/envelope, never from caller JSON. The controlguard
// approval is derived from the direct, confirmed Desktop operator decision and
// is rechecked by the app against exact capability and invocation.
func desktopComponentAction(owner componentActionOwner) desktoptransport.ComponentActionHandler {
	return func(ctx context.Context, binding desktopprotocol.SessionBinding, requestID desktopprotocol.RequestID, scope statussync.Scope, input desktoptransport.DesktopComponentActionInput) (json.RawMessage, error) {
		if owner == nil {
			return nil, &application.OperationError{Code: application.ErrorUnsupported, Err: errors.New("component action owner unavailable")}
		}
		runID := string(binding.RunID)
		if _, err := scope.OperatorIdentity(runID); err != nil {
			return nil, &application.OperationError{Code: application.ErrorNotFound, Err: err}
		}
		if requestID.Validate() != nil {
			return nil, &application.OperationError{Code: application.ErrorInvalidArgument, Err: errors.New("invalid request identity")}
		}
		ctx = controlguard.WithApproval(ctx, controlguard.Approval{
			RequestID:  string(requestID),
			Capability: string(capability.RuntimeServiceRestart),
			Invocation: controlguard.Invocation{Program: "codemcp", Args: []string{"component", string(input.Action), string(input.Target)}},
		})
		authorize := func(ctx context.Context, id capability.ID, target statussync.TargetID) error {
			if id != capability.RuntimeServiceRestart || target != input.Target {
				return errors.New("component action capability mismatch")
			}
			approval, ok := controlguard.ApprovalFromContext(ctx)
			if !ok || approval.RequestID != string(requestID) || approval.Capability != string(id) {
				return errors.New("component action review context missing")
			}
			// Re-read the scoped projection: the action must still be
			// supported AND allowed for this operator scope at this instant.
			targets, err := owner.ReadComponentStatuses(scope, runID, "", []statussync.TargetID{target})
			if err != nil || len(targets) != 1 {
				return errors.New("component action target unavailable")
			}
			for _, eligibility := range targets[0].Actions {
				if eligibility.Action == input.Action && eligibility.Supported && eligibility.Allowed {
					return nil
				}
			}
			return errors.New("component action is not allowed")
		}
		receipt, err := owner.ExecuteComponentAction(ctx, scope, app.ComponentActionRequest{
			RunID:                    runID,
			Target:                   input.Target,
			Action:                   input.Action,
			ExpectedRunGeneration:    input.ExpectedRunGeneration,
			ExpectedTargetGeneration: input.ExpectedTargetGeneration,
			IdempotencyKey:           input.IdempotencyKey,
			ConfirmDisruption:        input.ConfirmDisruption,
		}, authorize)
		if receipt.ID == "" {
			if err == nil {
				err = errors.New("component action returned no receipt")
			}
			switch {
			case errors.Is(err, statussync.ErrNotFound):
				return nil, &application.OperationError{Code: application.ErrorNotFound, Err: err}
			case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
				return nil, err
			default:
				return nil, &application.OperationError{Code: application.ErrorConflict, Err: err}
			}
		}
		// A reserved operation always reports its terminal ledger step
		// (failed/degraded/cancelled included) instead of an opaque error, so
		// the client can correlate the disruption it may have caused.
		return json.Marshal(receipt)
	}
}
