package desktoptransport

import (
	"context"
	"encoding/json"
	"strings"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
)

const maxTelegramBotTokenBytes = 8192

type desktopProtectedTelegramSetup struct {
	Token  string `json:"token"`
	UserID int64  `json:"user_id"`
}

// DesktopTelegramSetupResult is the only Telegram setup projection that leaves
// the Go owner: the bot token is never echoed, only its masked presentation.
type DesktopTelegramSetupResult struct {
	Token           DesktopTelegramToken `json:"token"`
	Enabled         bool                 `json:"enabled"`
	AuthorizedUsers []int64              `json:"authorized_users"`
}

type DesktopTelegramToken struct {
	Configured         bool   `json:"configured"`
	Masked             string `json:"masked,omitempty"`
	RuntimeSyncPending bool   `json:"runtime_sync_pending,omitempty"`
}

// dispatchDesktopTelegramSetup serves the protected native-only Telegram setup
// request. The bot token is supplied by the trusted native shell, decoded
// strictly, and handed to the canonical Telegram setup owner (which restores
// the previous credential when the authorized-user mutation fails).
func dispatchDesktopTelegramSetup(ctx context.Context, dispatcher OperationDispatcher, raw json.RawMessage) (any, error) {
	const id = capability.TelegramSetup
	spec, ok := capability.Lookup(id)
	if !ok || spec.Audience != capability.AudienceOperator ||
		spec.Authorization != capability.AuthorizationOperator || dispatcher == nil || !dispatcher.Bound(id) {
		return nil, applicationOperationError(application.ErrorUnsupported)
	}
	payload, err := decodeStrictJSON[InvokePayload](raw)
	if err != nil || !payload.Confirmed {
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	input, err := decodeStrictJSON[desktopProtectedTelegramSetup](payload.Input)
	if err != nil || input.UserID <= 0 {
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	token := strings.TrimSpace(input.Token)
	if token == "" || len(input.Token) > maxTelegramBotTokenBytes {
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
	result, err := dispatcher.Dispatch(
		application.WithOperationInterface(ctx, application.OperationInterfaceDesktop),
		application.DispatchRequest{Operation: id, Input: application.TelegramSetupInput{Token: token, UserID: input.UserID}},
	)
	if err != nil {
		return nil, err
	}
	setup, ok := result.Value.(application.TelegramSetupResult)
	if !ok {
		return nil, applicationOperationError(application.ErrorUnavailable)
	}
	masked := setup.Token.Value
	if strings.Contains(masked, token) {
		masked = ""
	}
	configured := true
	if setup.Token.Configured != nil {
		configured = *setup.Token.Configured
	}
	users := append([]int64{}, setup.AuthorizedUsers...)
	return DesktopTelegramSetupResult{
		Token:           DesktopTelegramToken{Configured: configured, Masked: masked, RuntimeSyncPending: setup.Token.RuntimeSyncPending},
		Enabled:         setup.Enabled,
		AuthorizedUsers: users,
	}, nil
}
