package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/notification"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopNotificationBridgeDeliversThroughAuthenticatedLauncherCallback(t *testing.T) {
	registry := newCallbackTestRegistry(t)
	broker := newDesktopCallbackBroker(registry)
	defer broker.close()
	session := attachCallbackTestSession(t, registry, broker)
	bridge := newDesktopNotificationBridge(broker)
	if !bridge.Available() {
		t.Fatal("notification bridge unavailable with attached capable launcher")
	}
	message := notification.LauncherNotification{
		ID: "approval.pending:req_1", Kind: notification.KindApprovalPending, Title: "Approval requested", Body: "run_command requires review",
		Timestamp: time.Now().UTC().Format(time.RFC3339Nano),
		DeepLink:  &notification.LauncherDeepLink{View: notification.DeepLinkApprovals, WorkspaceID: "ws_a", ResourceID: "req_1"},
		Actions:   []notification.LauncherAction{{ID: "approve", Label: "Approve", Operation: capability.RequestApprove, Input: json.RawMessage(`{"ID":"req_1"}`)}},
	}
	errCh := make(chan error, 1)
	go func() { errCh <- bridge.Notify(context.Background(), message) }()
	request, err := readWireFrame(session.clientConn)
	if err != nil {
		t.Fatal(err)
	}
	if request.Envelope.Kind != desktopprotocol.KindCallbackRequest || request.Envelope.Name != NotificationShowCallback {
		t.Fatalf("callback=%#v", request.Envelope)
	}
	var got notification.LauncherNotification
	if err := json.Unmarshal(request.Envelope.Payload, &got); err != nil {
		t.Fatal(err)
	}
	if got.ID != message.ID || got.DeepLink == nil || got.DeepLink.View != notification.DeepLinkApprovals || len(got.Actions) != 1 || got.Actions[0].Operation != capability.RequestApprove {
		t.Fatalf("notification=%#v", got)
	}
	responsePayload, _ := json.Marshal(NotificationShowResponse{Delivered: true})
	if err := broker.resolve(session.info.Binding.SessionID, callbackResponse(session.info.Binding, request.Envelope.RequestID, responsePayload)); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-errCh:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("notification callback did not complete")
	}
}

func TestDesktopNotificationBridgeClassifiesLauncherDisconnect(t *testing.T) {
	registry := newCallbackTestRegistry(t)
	broker := newDesktopCallbackBroker(registry)
	defer broker.close()
	session := attachCallbackTestSession(t, registry, broker)
	bridge := newDesktopNotificationBridge(broker)
	errCh := make(chan error, 1)
	go func() {
		errCh <- bridge.Notify(context.Background(), notification.LauncherNotification{ID: "cmp_1", Kind: notification.Kind("completion.accepted"), Title: "Done", Body: "Finished"})
	}()
	request, err := readWireFrame(session.clientConn)
	if err != nil {
		t.Fatal(err)
	}
	if request.Envelope.Name != NotificationShowCallback {
		t.Fatalf("callback name=%q", request.Envelope.Name)
	}
	broker.detach(session.info.Binding.SessionID, errors.New("launcher disconnected"))
	select {
	case err := <-errCh:
		if !errors.Is(err, notification.ErrProviderDisconnected) {
			t.Fatalf("error=%v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("disconnect did not unblock notification callback")
	}
}

func TestDesktopNotificationBridgeTreatsUserSuppressionAsIntentional(t *testing.T) {
	registry := newCallbackTestRegistry(t)
	broker := newDesktopCallbackBroker(registry)
	defer broker.close()
	session := attachCallbackTestSession(t, registry, broker)
	bridge := newDesktopNotificationBridge(broker)
	errCh := make(chan error, 1)
	go func() {
		errCh <- bridge.Notify(context.Background(), notification.LauncherNotification{
			ID: "completion:cmp_1", Kind: notification.KindCompletionAccepted, Title: "Agent completed",
		})
	}()
	request, err := readWireFrame(session.clientConn)
	if err != nil {
		t.Fatal(err)
	}
	response, err := json.Marshal(NotificationShowResponse{Suppressed: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := broker.resolve(session.info.Binding.SessionID, callbackResponse(session.info.Binding, request.Envelope.RequestID, response)); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-errCh:
		if !errors.Is(err, notification.ErrProviderSuppressed) {
			t.Fatalf("user suppression should not be a transport failure: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("suppressed notification callback did not complete")
	}
}

func TestDesktopNotificationBridgeRequiresAdvertisedCapability(t *testing.T) {
	registry := newCallbackTestRegistry(t)
	broker := newDesktopCallbackBroker(registry)
	defer broker.close()
	session := attachCallbackTestSession(t, registry, broker)
	broker.mu.Lock()
	endpoint := broker.hosts[session.info.Binding.SessionID]
	endpoint.info.Host.NativeNotifications = false
	broker.mu.Unlock()
	bridge := newDesktopNotificationBridge(broker)
	if bridge.Available() {
		t.Fatal("notification bridge available without advertised launcher capability")
	}
	if err := bridge.Notify(t.Context(), notification.LauncherNotification{ID: "cmp_1"}); !errors.Is(err, notification.ErrProviderUnavailable) {
		t.Fatalf("error=%v", err)
	}
}
