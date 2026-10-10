package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"go.mewis.me/codemcp/internal/notification"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

const NotificationShowCallback = "notification.show"

type NotificationShowResponse struct {
	Delivered  bool `json:"delivered"`
	Suppressed bool `json:"suppressed,omitempty"`
}

type DesktopNotificationBridge struct {
	callbacks *desktopCallbackBroker
}

var _ notification.LauncherNotifier = (*DesktopNotificationBridge)(nil)

func newDesktopNotificationBridge(callbacks *desktopCallbackBroker) *DesktopNotificationBridge {
	return &DesktopNotificationBridge{callbacks: callbacks}
}

func (bridge *DesktopNotificationBridge) Available() bool {
	if bridge == nil || bridge.callbacks == nil {
		return false
	}
	_, ok := bridge.callbacks.notificationSession()
	return ok
}

func (bridge *DesktopNotificationBridge) Notify(ctx context.Context, message notification.LauncherNotification) error {
	if bridge == nil || bridge.callbacks == nil {
		return notification.ErrProviderUnavailable
	}
	info, ok := bridge.callbacks.notificationSession()
	if !ok {
		return notification.ErrProviderUnavailable
	}
	payload, err := json.Marshal(message)
	if err != nil {
		return fmt.Errorf("encode desktop notification: %w", err)
	}
	if len(payload) > desktopprotocol.MaxPayloadBytes {
		return desktopProtocolError(desktopprotocol.ErrorTooLarge, "desktop notification payload exceeds protocol limit")
	}
	responsePayload, err := bridge.callbacks.call(ctx, info.Binding.SessionID, NotificationShowCallback, payload)
	if err != nil {
		if !bridge.callbacks.notificationSessionAttached(info.Binding.SessionID) {
			return fmt.Errorf("%w: launcher control channel was lost", notification.ErrProviderDisconnected)
		}
		return err
	}
	var response NotificationShowResponse
	if err := decodeNotificationResponse(responsePayload, &response); err != nil {
		return err
	}
	if response.Suppressed && !response.Delivered {
		return notification.ErrProviderSuppressed
	}
	if !response.Delivered {
		return errors.New("launcher did not confirm native notification delivery")
	}
	return nil
}

func decodeNotificationResponse(data json.RawMessage, target any) error {
	if len(data) == 0 {
		return errors.New("desktop notification response is empty")
	}
	if len(data) > desktopprotocol.MaxPayloadBytes {
		return desktopProtocolError(desktopprotocol.ErrorTooLarge, "desktop notification response exceeds protocol limit")
	}
	if err := json.Unmarshal(data, target); err != nil {
		return fmt.Errorf("decode desktop notification response: %w", err)
	}
	return nil
}
