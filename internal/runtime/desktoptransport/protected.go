package desktoptransport

import (
	"context"
	"encoding/json"
	"strings"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
)

// Protected Desktop requests carry secrets or one-time credentials. Only the
// trusted native process may submit them, by exact name, over the
// authenticated control channel. Generic dispatch never serves them.
const (
	ProtectedLLMCredentialSetRequest = "desktop.llm.credential.set"
	ProtectedMCPRotateRequest        = "desktop.auth.mcp.rotate"
	ProtectedConfigMutateRequest     = "desktop.config.mutate"
	ProtectedTelegramSetupRequest    = "desktop.telegram.setup"
)

// IsProtectedDesktopRequest matches exact protected names only; no prefix rule.
func IsProtectedDesktopRequest(name string) bool {
	switch name {
	case ProtectedLLMCredentialSetRequest, ProtectedMCPRotateRequest, ProtectedConfigMutateRequest, ProtectedTelegramSetupRequest:
		return true
	}
	return false
}

// dispatchDesktopMCPRotate rotates the MCP token through the canonical
// operation. The raw one-time token is returned to the native caller only.
func dispatchDesktopMCPRotate(ctx context.Context, dispatcher OperationDispatcher, raw json.RawMessage) (any, error) {
	const id = capability.AuthMCPRotate
	spec, ok := capability.Lookup(id)
	if !ok || spec.Audience != capability.AudienceOperator ||
		spec.Authorization != capability.AuthorizationOperator || dispatcher == nil || !dispatcher.Bound(id) {
		return nil, applicationOperationError(application.ErrorUnsupported)
	}
	payload, err := decodeStrictJSON[InvokePayload](raw)
	if err != nil || !payload.Confirmed {
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	if _, err := decodeStrictJSON[struct{}](payload.Input); err != nil {
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	result, err := dispatcher.Dispatch(
		application.WithOperationInterface(ctx, application.OperationInterfaceDesktop),
		application.DispatchRequest{Operation: id},
	)
	if err != nil {
		return nil, err
	}
	rotation, ok := result.Value.(application.AuthRotationResult)
	if !ok || strings.TrimSpace(rotation.Token) == "" {
		return nil, applicationOperationError(application.ErrorUnavailable)
	}
	return rotation, nil
}

// dispatchDesktopConfigMutate applies a typed configuration mutation. The
// canonical config.set handler only accepts the Go DTO on this path.
func dispatchDesktopConfigMutate(ctx context.Context, dispatcher OperationDispatcher, raw json.RawMessage) (any, error) {
	const id = capability.ConfigSet
	spec, ok := capability.Lookup(id)
	if !ok || spec.Audience != capability.AudienceOperator ||
		spec.Authorization != capability.AuthorizationOperator || dispatcher == nil || !dispatcher.Bound(id) {
		return nil, applicationOperationError(application.ErrorUnsupported)
	}
	payload, err := decodeStrictJSON[InvokePayload](raw)
	if err != nil || !payload.Confirmed {
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	input, err := decodeStrictJSON[application.DesktopConfigMutationInput](payload.Input)
	if err != nil {
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	result, err := dispatcher.Dispatch(
		application.WithOperationInterface(ctx, application.OperationInterfaceDesktop),
		application.DispatchRequest{Operation: id, Input: input},
	)
	if err != nil {
		return nil, err
	}
	return result.Value, nil
}
