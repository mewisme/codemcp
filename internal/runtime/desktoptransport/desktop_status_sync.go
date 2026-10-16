package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

const desktopStatusPageLimit = 24

type desktopStatusSyncInput struct {
	Target      statussync.TargetID   `json:"target,omitempty"`
	Targets     []statussync.TargetID `json:"targets,omitempty"`
	WorkspaceID string                `json:"workspace_id,omitempty"`
	Since       string                `json:"since,omitempty"`
	WaitMS      int                   `json:"wait_ms,omitempty"`
	PageAfter   statussync.TargetID   `json:"page_after,omitempty"`
	PageCursor  string                `json:"page_cursor,omitempty"`
}

func decodeDesktopStatusSync(raw json.RawMessage) (desktopStatusSyncInput, error) {
	payload, err := decodeStrictJSON[InvokePayload](raw)
	if err != nil || payload.Confirmed {
		return desktopStatusSyncInput{}, applicationOperationError("invalid_argument")
	}
	input, err := decodeStrictJSON[desktopStatusSyncInput](payload.Input)
	if err != nil || input.WaitMS < 0 || input.WaitMS > 20000 || len(input.Since) > 512 ||
		len(input.Targets) > 100 || (input.Target != "" && len(input.Targets) > 0) ||
		(input.PageAfter == "") != (input.PageCursor == "") ||
		(input.PageAfter != "" && (input.Target != "" || len(input.Targets) != 0 || input.Since != "")) ||
		len(input.PageCursor) > 512 {
		return desktopStatusSyncInput{}, applicationOperationError("invalid_argument")
	}
	if input.Target != "" {
		input.Targets = []statussync.TargetID{input.Target}
	}
	seen := make(map[statussync.TargetID]bool, len(input.Targets))
	for _, id := range input.Targets {
		if _, _, err := statussync.ParseTargetID(string(id)); err != nil || seen[id] {
			return desktopStatusSyncInput{}, applicationOperationError("invalid_argument")
		}
		seen[id] = true
	}
	if input.WorkspaceID != "" {
		if _, err := statussync.MakeTargetID(statussync.KindWorkspace, input.WorkspaceID); err != nil {
			return desktopStatusSyncInput{}, applicationOperationError("invalid_argument")
		}
	}
	if input.PageAfter != "" {
		if _, _, err := statussync.ParseTargetID(string(input.PageAfter)); err != nil {
			return desktopStatusSyncInput{}, applicationOperationError("invalid_argument")
		}
	}
	if input.Since == "" {
		input.WaitMS = 0
	}
	return input, nil
}

func (server *Server) handleDesktopStatusSync(ctx context.Context, binding desktopprotocol.SessionBinding, request desktopprotocol.Envelope) desktopprotocol.Envelope {
	respond := func(err *desktopprotocol.ProtocolError, payload json.RawMessage) desktopprotocol.Envelope {
		return responseEnvelope(binding, request.RequestID, err, payload)
	}
	spec, ok := capability.Lookup(capability.RuntimeStatusSync)
	contract, visible := spec.Surface(capability.SurfaceDesktop)
	if !ok || !visible || contract.State == capability.SurfaceExempt ||
		spec.Authorization != capability.AuthorizationOperator || !spec.Effects.ReadOnly ||
		server.operations == nil || !server.operations.Bound(capability.RuntimeStatusSync) ||
		server.statusHub == nil || server.statusScope == nil {
		return respond(protocolErrorFromApplication(applicationOperationError("unsupported")), nil)
	}
	if server.statusHub.RunID() != string(binding.RunID) {
		return respond(&desktopprotocol.ProtocolError{Code: desktopprotocol.ErrorStaleSession, Stale: true, Message: "desktop runtime run changed"}, nil)
	}
	input, err := decodeDesktopStatusSync(request.Payload)
	if err != nil {
		return respond(protocolErrorFromApplication(err), nil)
	}
	if server.statusSlots == nil {
		return respond(protocolErrorFromApplication(applicationOperationError("unavailable")), nil)
	}
	select {
	case server.statusSlots <- struct{}{}:
		defer func() { <-server.statusSlots }()
	default:
		return respond(protocolErrorFromApplication(applicationOperationError("unavailable")), nil)
	}
	scope, err := server.statusScope(ctx)
	if err != nil {
		return respond(protocolErrorFromApplication(applicationOperationError("unavailable")), nil)
	}
	query := statussync.HubQuery{
		RunID: string(binding.RunID), Scope: scope,
		WorkspaceID: input.WorkspaceID, Targets: input.Targets,
		Since: input.Since, Wait: time.Duration(input.WaitMS) * time.Millisecond,
	}
	if err := scope.ValidateQuery(query.RunID, query.WorkspaceID, query.Targets); err != nil {
		return respond(protocolErrorFromApplication(applicationOperationError("not_found")), nil)
	}
	var result statussync.Response
	if input.Since == "" && len(input.Targets) == 0 {
		result, err = server.statusHub.QueryFullPage(ctx, query, input.PageAfter, input.PageCursor, desktopStatusPageLimit)
	} else {
		result, err = server.statusHub.Query(ctx, query)
	}
	if err != nil {
		switch {
		case errors.Is(err, statussync.ErrNotFound):
			return respond(protocolErrorFromApplication(applicationOperationError("not_found")), nil)
		case errors.Is(err, statussync.ErrPageSnapshotChanged):
			return respond(&desktopprotocol.ProtocolError{Code: desktopprotocol.ErrorConflict, Stale: true, Message: "status page snapshot changed"}, nil)
		case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
			return respond(protocolErrorFromApplication(err), nil)
		default:
			return respond(protocolErrorFromApplication(applicationOperationError("unavailable")), nil)
		}
	}
	if result.RunID != string(binding.RunID) || result.Validate() != nil {
		return respond(&desktopprotocol.ProtocolError{Code: desktopprotocol.ErrorStaleSession, Stale: true, Message: "desktop status response is stale"}, nil)
	}
	data, err := marshalPayload(result)
	if err != nil {
		return respond(protocolErrorFromDesktopProtocol(err), nil)
	}
	return respond(nil, data)
}
