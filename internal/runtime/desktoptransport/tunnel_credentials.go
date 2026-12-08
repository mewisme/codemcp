package desktoptransport

import (
	"context"
	"encoding/json"
	"strings"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
)

// DesktopTunnelCredentialSetRequest is the protected native-to-Go route for
// tunnel runtime/admin keys. Generic Desktop JSON never carries these values.
const DesktopTunnelCredentialSetRequest = "desktop.tunnel.credential.set"

const (
	desktopTunnelCredentialKindAdmin   = "admin"
	desktopTunnelCredentialKindRuntime = "runtime"
	desktopTunnelCredentialLimit       = 8192
)

type desktopProtectedTunnelCredential struct {
	Kind       string `json:"kind"`
	Credential string `json:"credential"`
}

// protectedTunnelCredentialOnly reports operations whose sole purpose is to
// accept a raw credential and which therefore exist only behind the protected
// native route.
func protectedTunnelCredentialOnly(id capability.ID) bool {
	return id == capability.TunnelAdminKeySet
}

// genericTunnelInputCarriesCredential reports whether a generic Desktop
// request for a tunnel operation embeds a runtime credential. Presence of a
// non-null credential field is rejected regardless of value or key spelling.
func genericTunnelInputCarriesCredential(id capability.ID, raw json.RawMessage) bool {
	if id != capability.TunnelConfigure && id != capability.TunnelUse {
		return false
	}
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return false
	}
	return jsonContainsCredentialField(value)
}

func jsonContainsCredentialField(value any) bool {
	switch typed := value.(type) {
	case map[string]any:
		for key, child := range typed {
			normalized := strings.NewReplacer("_", "", "-", "").Replace(strings.ToLower(key))
			if (normalized == "apikey" || normalized == "runtimeapikey") && child != nil {
				return true
			}
			if jsonContainsCredentialField(child) {
				return true
			}
		}
	case []any:
		for _, child := range typed {
			if jsonContainsCredentialField(child) {
				return true
			}
		}
	}
	return false
}

func dispatchDesktopTunnelCredentialSet(ctx context.Context, dispatcher OperationDispatcher, raw json.RawMessage) (any, error) {
	payload, err := decodeStrictJSON[InvokePayload](raw)
	if err != nil || !payload.Confirmed {
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	input, err := decodeStrictJSON[desktopProtectedTunnelCredential](payload.Input)
	credential := strings.TrimSpace(input.Credential)
	if err != nil || credential == "" || len(input.Credential) > desktopTunnelCredentialLimit {
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	var (
		id    capability.ID
		value any
	)
	switch input.Kind {
	case desktopTunnelCredentialKindAdmin:
		id = capability.TunnelAdminKeySet
		value = application.TunnelAdminKeyInput{Key: credential, KeySource: "desktop-protected"}
	case desktopTunnelCredentialKindRuntime:
		id = capability.TunnelConfigure
		value = application.TunnelConfigureInput{Runtime: &application.TunnelRuntimeInput{APIKey: &credential}}
	default:
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	spec, ok := capability.Lookup(id)
	if !ok || spec.Audience != capability.AudienceOperator ||
		spec.Authorization != capability.AuthorizationOperator || dispatcher == nil || !dispatcher.Bound(id) {
		return nil, applicationOperationError(application.ErrorUnsupported)
	}
	result, err := dispatcher.Dispatch(
		application.WithOperationInterface(ctx, application.OperationInterfaceDesktop),
		application.DispatchRequest{Operation: id, Input: value},
	)
	if err != nil {
		return nil, err
	}
	return result.Value, nil
}
