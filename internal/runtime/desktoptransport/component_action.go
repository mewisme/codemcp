package desktoptransport

import (
	"context"
	"encoding/json"
	"strings"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

// DesktopComponentActionInput is the complete, strictly decoded Desktop request
// for an independent component action. Run, operator and session identity are
// never part of the payload: they come from the authenticated binding/scope.
type DesktopComponentActionInput struct {
	Target                   statussync.TargetID `json:"target"`
	Action                   statussync.Action   `json:"action"`
	ExpectedRunGeneration    uint64              `json:"expected_run_generation"`
	ExpectedTargetGeneration uint64              `json:"expected_target_generation"`
	IdempotencyKey           string              `json:"idempotency_key"`
	ConfirmDisruption        bool                `json:"confirm_disruption"`
}

// ComponentActionHandler executes one authenticated Desktop component action
// in the composition root and returns a marshalled sanitized operation receipt.
type ComponentActionHandler func(context.Context, desktopprotocol.SessionBinding, desktopprotocol.RequestID, statussync.Scope, DesktopComponentActionInput) (json.RawMessage, error)

const maxDesktopIdempotencyKey = 128

func decodeDesktopComponentAction(raw json.RawMessage) (DesktopComponentActionInput, error) {
	payload, err := decodeStrictJSON[InvokePayload](raw)
	if err != nil || !payload.Confirmed {
		return DesktopComponentActionInput{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	input, err := decodeStrictJSON[DesktopComponentActionInput](payload.Input)
	if err != nil || input.ExpectedRunGeneration == 0 || input.IdempotencyKey == "" ||
		len(input.IdempotencyKey) > maxDesktopIdempotencyKey ||
		strings.ContainsAny(input.IdempotencyKey, " /\\\r\n\t") || strings.Contains(input.IdempotencyKey, "..") {
		return DesktopComponentActionInput{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	if _, _, err := statussync.ParseTargetID(string(input.Target)); err != nil {
		return DesktopComponentActionInput{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	switch input.Action {
	case statussync.ActionRestart, statussync.ActionReconnect, statussync.ActionRefresh:
	default:
		return DesktopComponentActionInput{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	return input, nil
}

// handleDesktopComponentAction owns canonical runtime.service.restart for the
// Desktop surface. It never falls through to the legacy /services/restart
// dispatcher, whose PID acknowledgement is not an operation receipt.
func (server *Server) handleDesktopComponentAction(ctx context.Context, binding desktopprotocol.SessionBinding, request desktopprotocol.Envelope) desktopprotocol.Envelope {
	respond := func(err *desktopprotocol.ProtocolError, payload json.RawMessage) desktopprotocol.Envelope {
		return responseEnvelope(binding, request.RequestID, err, payload)
	}
	spec, ok := capability.Lookup(capability.RuntimeServiceRestart)
	contract, visible := spec.Surface(capability.SurfaceDesktop)
	if !ok || !visible || contract.State == capability.SurfaceExempt ||
		spec.Authorization != capability.AuthorizationOperator || spec.Kind != capability.KindRuntime ||
		server.componentAction == nil || server.statusHub == nil || server.statusScope == nil {
		return respond(protocolErrorFromApplication(applicationOperationError(application.ErrorUnsupported)), nil)
	}
	if server.statusHub.RunID() != string(binding.RunID) {
		return respond(&desktopprotocol.ProtocolError{Code: desktopprotocol.ErrorStaleSession, Stale: true, Message: "desktop runtime run changed"}, nil)
	}
	input, err := decodeDesktopComponentAction(request.Payload)
	if err != nil {
		return respond(protocolErrorFromApplication(err), nil)
	}
	scope, err := server.statusScope(ctx)
	if err != nil {
		return respond(protocolErrorFromApplication(applicationOperationError(application.ErrorUnavailable)), nil)
	}
	// The scope must be a direct operator scope of this exact run, and must
	// select the requested target; absent and forbidden are indistinguishable.
	if _, err := scope.OperatorIdentity(string(binding.RunID)); err != nil ||
		scope.ValidateQuery(string(binding.RunID), "", []statussync.TargetID{input.Target}) != nil ||
		!scope.GrantsTarget(string(binding.RunID), input.Target) {
		return respond(protocolErrorFromApplication(applicationOperationError(application.ErrorNotFound)), nil)
	}
	receipt, err := server.componentAction(ctx, binding, request.RequestID, scope, input)
	if err != nil {
		return respond(protocolErrorFromApplication(err), nil)
	}
	if len(receipt) == 0 {
		return respond(protocolErrorFromApplication(applicationOperationError(application.ErrorUnavailable)), nil)
	}
	payload, err := marshalPayload(receipt)
	if err != nil {
		return respond(protocolErrorFromDesktopProtocol(err), nil)
	}
	return respond(nil, payload)
}

// componentActionCatalog reports Desktop restart readiness from the component
// action owner instead of the legacy dispatcher binding it must not use.
type componentActionCatalog struct {
	OperationDispatcher
	componentAction bool
}

func (catalog componentActionCatalog) Bound(id capability.ID) bool {
	if id == capability.RuntimeServiceRestart {
		return catalog.componentAction
	}
	return catalog.OperationDispatcher != nil && catalog.OperationDispatcher.Bound(id)
}

func (server *Server) catalogDispatcher() OperationDispatcher {
	return componentActionCatalog{OperationDispatcher: server.operations, componentAction: server.componentAction != nil && server.statusHub != nil && server.statusScope != nil}
}
