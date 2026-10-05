package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/idgen"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

type callbackTestSession struct {
	info       desktopprotocol.SessionInfo
	credential string
	lease      *desktopprotocol.ChannelLease
	serverConn net.Conn
	clientConn net.Conn
}

func newCallbackTestRegistry(t *testing.T) *desktopprotocol.Registry {
	t.Helper()
	registry, err := desktopprotocol.NewRegistry(desktopprotocol.RegistryOptions{
		RuntimeID:      desktopprotocol.RuntimeID(idgen.Must("inst", 16)),
		RunID:          desktopprotocol.RunID(idgen.Must("run", 8)),
		TargetID:       desktopprotocol.TargetID(idgen.Must("target", 8)),
		RequestTimeout: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(registry.Close)
	return registry
}

func attachCallbackTestSession(t *testing.T, registry *desktopprotocol.Registry, broker *desktopCallbackBroker) callbackTestSession {
	t.Helper()
	var bootstrap string
	if err := registry.IssueBootstrap(func(secret string, _ time.Time) error {
		bootstrap = secret
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	target := registry.RuntimeBinding().TargetID
	var credential string
	info, err := registry.Handshake(t.Context(), bootstrap, desktopprotocol.Hello{
		SupportedVersions: []int{desktopprotocol.Version},
		TargetID:          target,
		Host: desktopprotocol.HostCapabilities{
			Engine: "webview2", ProfileID: desktopprotocol.ProfileID(idgen.Must("profile", 8)), NativeNotifications: true, MaxSurfaces: 4,
			Surface: desktopprotocol.SurfaceCapabilities{Navigate: true, Evaluate: true, Close: true},
		},
	}, func(_ desktopprotocol.SessionBinding, secret string) error {
		credential = secret
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	lease, err := registry.AttachChannel(info.Binding, credential, desktopprotocol.ChannelControl)
	if err != nil {
		t.Fatal(err)
	}
	serverConn, clientConn := net.Pipe()
	if err := broker.attach(info, credential, &lockedWriter{writer: serverConn}, context.Background()); err != nil {
		lease.Close()
		_ = serverConn.Close()
		_ = clientConn.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		broker.detach(info.Binding.SessionID, errors.New("test cleanup"))
		lease.Close()
		_ = serverConn.Close()
		_ = clientConn.Close()
	})
	return callbackTestSession{
		info: info, credential: credential, lease: lease,
		serverConn: serverConn, clientConn: clientConn,
	}
}

func callbackResponse(binding desktopprotocol.SessionBinding, requestID desktopprotocol.RequestID, payload json.RawMessage) desktopprotocol.Envelope {
	return desktopprotocol.Envelope{
		Version: binding.Version, Kind: desktopprotocol.KindCallbackResponse, Channel: desktopprotocol.ChannelControl,
		RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
		SessionID: binding.SessionID, RequestID: requestID, Payload: payload,
	}
}

func TestDesktopCallbackBrokerCorrelatesResponsesWithinOwningSession(t *testing.T) {
	registry := newCallbackTestRegistry(t)
	broker := newDesktopCallbackBroker(registry)
	defer broker.close()
	first := attachCallbackTestSession(t, registry, broker)
	second := attachCallbackTestSession(t, registry, broker)

	type callResult struct {
		payload json.RawMessage
		err     error
	}
	resultCh := make(chan callResult, 1)
	go func() {
		payload, err := broker.call(context.Background(), first.info.Binding.SessionID, SurfaceEvaluateCallback, json.RawMessage("{}"))
		resultCh <- callResult{payload: payload, err: err}
	}()
	request, err := readWireFrame(first.clientConn)
	if err != nil {
		t.Fatal(err)
	}
	if request.Envelope.Kind != desktopprotocol.KindCallbackRequest || request.Envelope.Name != SurfaceEvaluateCallback {
		t.Fatalf("request=%#v", request.Envelope)
	}

	wrong := callbackResponse(second.info.Binding, request.Envelope.RequestID, json.RawMessage(`{"value":false}`))
	if err := broker.resolve(second.info.Binding.SessionID, wrong); err != nil {
		t.Fatal(err)
	}
	select {
	case result := <-resultCh:
		t.Fatalf("foreign session resolved callback: %#v", result)
	case <-time.After(10 * time.Millisecond):
	}

	want := json.RawMessage(`{"value":true}`)
	if err := broker.resolve(first.info.Binding.SessionID, callbackResponse(first.info.Binding, request.Envelope.RequestID, want)); err != nil {
		t.Fatal(err)
	}
	select {
	case result := <-resultCh:
		if result.err != nil || string(result.payload) != string(want) {
			t.Fatalf("result=%#v", result)
		}
	case <-time.After(100 * time.Millisecond):
		t.Fatal("owning session callback response was not delivered")
	}
}

func TestDesktopCallbackBrokerHostLossUnblocksPendingCall(t *testing.T) {
	registry := newCallbackTestRegistry(t)
	broker := newDesktopCallbackBroker(registry)
	defer broker.close()
	session := attachCallbackTestSession(t, registry, broker)

	errCh := make(chan error, 1)
	go func() {
		_, err := broker.call(context.Background(), session.info.Binding.SessionID, SurfaceEvaluateCallback, json.RawMessage("{}"))
		errCh <- err
	}()
	request, err := readWireFrame(session.clientConn)
	if err != nil {
		t.Fatal(err)
	}
	if request.Envelope.Kind != desktopprotocol.KindCallbackRequest {
		t.Fatalf("request=%#v", request.Envelope)
	}
	broker.detach(session.info.Binding.SessionID, errors.New("launcher disconnected"))
	select {
	case err := <-errCh:
		if err == nil {
			t.Fatal("pending callback succeeded after host loss")
		}
	case <-time.After(100 * time.Millisecond):
		t.Fatal("pending callback leaked after host loss")
	}

	deadline := time.Now().Add(100 * time.Millisecond)
	for {
		info, authErr := registry.Authenticate(session.info.Binding, session.credential)
		if authErr != nil {
			t.Fatal(authErr)
		}
		if info.PendingRequests == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("pending requests=%d after host loss", info.PendingRequests)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestDesktopCallbackBrokerCancellationEmitsCancelFrame(t *testing.T) {
	registry := newCallbackTestRegistry(t)
	broker := newDesktopCallbackBroker(registry)
	defer broker.close()
	session := attachCallbackTestSession(t, registry, broker)

	ctx, cancel := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() {
		_, err := broker.call(ctx, session.info.Binding.SessionID, SurfaceEvaluateCallback, json.RawMessage("{}"))
		errCh <- err
	}()
	request, err := readWireFrame(session.clientConn)
	if err != nil {
		t.Fatal(err)
	}
	cancel()
	cancelFrame, err := readWireFrame(session.clientConn)
	if err != nil {
		t.Fatal(err)
	}
	if cancelFrame.Envelope.Kind != desktopprotocol.KindCancel ||
		cancelFrame.Envelope.RequestID != request.Envelope.RequestID {
		t.Fatalf("cancel frame=%#v request=%#v", cancelFrame.Envelope, request.Envelope)
	}
	select {
	case err := <-errCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("callback cancel error=%v", err)
		}
	case <-time.After(100 * time.Millisecond):
		t.Fatal("cancelled callback did not return")
	}
}
