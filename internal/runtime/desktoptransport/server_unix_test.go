//go:build linux

package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/activity"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	runtimeevent "go.mewis.me/codemcp/internal/runtime/event"
)

func TestServerSweepsExpiredSessionsAndStopsOnClose(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry, err := desktopprotocol.NewRegistry(desktopprotocol.RegistryOptions{
		RuntimeID:        desktopprotocol.RuntimeID("inst_0123456789abcdef0123456789abcdef"),
		RunID:            desktopprotocol.RunID("run_0123456789abcdef"),
		TargetID:         desktopprotocol.TargetID("target_0123456789abcdef"),
		HeartbeatTimeout: 150 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	server, err := Start(t.Context(), Options{Root: root, Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	var bootstrap string
	if err := server.IssueBootstrap(func(secret string, _ time.Time) error { bootstrap = secret; return nil }); err != nil {
		t.Fatal(err)
	}
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, credential := openControlSession(t, endpoint, registry.RuntimeBinding(), bootstrap)
	defer control.Close()
	if registry.SessionCount() != 1 {
		t.Fatal("session was not registered")
	}
	deadline := time.Now().Add(3 * time.Second)
	for registry.SessionCount() != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if registry.SessionCount() != 0 {
		t.Fatal("server did not sweep expired session")
	}
	if err := server.Close(); err != nil {
		t.Fatal(err)
	}
	if err := server.Close(); err != nil {
		t.Fatal(err)
	}
	_ = binding
	_ = credential
}

func TestDesktopIdleConnectionReadIsBounded(t *testing.T) {
	reader, writer := net.Pipe()
	defer reader.Close()
	defer writer.Close()
	_, err := readDesktopChannelFrame(reader, 15*time.Millisecond)
	var networkError net.Error
	if !errors.As(err, &networkError) || !networkError.Timeout() {
		t.Fatalf("idle read error=%v, expected read deadline", err)
	}
}

func TestDesktopTransportNeverPublishesCancelledRuntimeLink(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry := testRegistry(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	server, err := Start(ctx, Options{Root: root, Registry: registry})
	if server != nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled runtime advertised a desktop transport: %v %v", server, err)
	}
	if _, err := os.Stat(PathAt(root)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("canceled runtime left a ready discovery: %v", err)
	}
	_, socket := unixSocketLocation(root)
	if _, err := os.Lstat(socket); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("canceled runtime opened a socket: %v", err)
	}
}

func TestDesktopTransportFailedDiscoveryDrainsWorkersAndPreservesExistingOwnerPath(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry := testRegistry(t)
	// Fail atomic publication without relying on filesystem permissions.
	// The conflicting path is not our discovery generation and must survive.
	if err := os.MkdirAll(PathAt(root), 0700); err != nil {
		t.Fatal(err)
	}
	server, err := Start(t.Context(), Options{Root: root, Registry: registry})
	if err == nil || server != nil {
		t.Fatalf("discovery publication unexpectedly succeeded: %+v", server)
	}
	info, statErr := os.Stat(PathAt(root))
	if statErr != nil || !info.IsDir() {
		t.Fatalf("startup removed unrelated occupant of discovery path: %v", statErr)
	}
	_, socket := unixSocketLocation(root)
	if _, err := os.Lstat(socket); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed startup left an active native Desktop listener: %v", err)
	}
}

func TestDisconnectedControlRequestDrainCannotHoldTransportSlotForever(t *testing.T) {
	var requests sync.WaitGroup
	requests.Add(1)
	if waitDesktopRequests(&requests, 15*time.Millisecond) {
		t.Fatal("blocked control operation unexpectedly drained")
	}
	requests.Done()
	if !waitDesktopRequests(&requests, time.Second) {
		t.Fatal("finished control operation did not drain")
	}
}

func TestExplicitDesktopCloseReclaimsAuthenticatedSession(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, credential := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	stream := attachChannel(t, endpoint, binding, credential, desktopprotocol.ChannelStream)
	defer stream.Close()
	closeMessage := heartbeatEnvelope(binding, desktopprotocol.ChannelControl)
	closeMessage.Kind = desktopprotocol.KindClose
	if err := writeWireFrame(control, wireFrame{Envelope: closeMessage}); err != nil {
		t.Fatal(err)
	}
	waitSessionReleased(t, registry, binding, credential)
	if _, err := registry.AttachChannel(binding, credential, desktopprotocol.ChannelControl); !desktopprotocol.IsErrorCode(err, desktopprotocol.ErrorUnauthenticated) {
		t.Fatalf("explicitly closed session unexpectedly reattached: %v", err)
	}
}

func TestTransportSurvivesRepeatedDesktopReconnectsBeyondSessionLimit(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	for attempt := range 32 {
		control, binding, credential := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
		stream := attachChannel(t, endpoint, binding, credential, desktopprotocol.ChannelStream)
		if err := stream.Close(); err != nil {
			t.Fatalf("attempt %d close stream: %v", attempt, err)
		}
		if err := control.Close(); err != nil {
			t.Fatalf("attempt %d close control: %v", attempt, err)
		}
		waitSessionReleased(t, registry, binding, credential)
	}
}

func TestHandshakeCapacityRejectionIsStructuredAndCredentialFree(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry, err := desktopprotocol.NewRegistry(desktopprotocol.RegistryOptions{
		RuntimeID:   desktopprotocol.RuntimeID("inst_0123456789abcdef0123456789abcdef"),
		RunID:       desktopprotocol.RunID("run_0123456789abcdef"),
		TargetID:    desktopprotocol.TargetID("target_0123456789abcdef"),
		MaxSessions: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	server, err := Start(t.Context(), Options{Root: root, Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, credential := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	stream := attachChannel(t, endpoint, binding, credential, desktopprotocol.ChannelStream)
	defer stream.Close()

	rejected, err := DialEndpoint(t.Context(), endpoint)
	if err != nil {
		t.Fatal(err)
	}
	defer rejected.Close()
	helloPayload, err := json.Marshal(testHello(registry.RuntimeBinding().TargetID))
	if err != nil {
		t.Fatal(err)
	}
	if err := writeWireFrame(rejected, wireFrame{
		Auth: issueServerBootstrap(t, server),
		Envelope: desktopprotocol.Envelope{
			Version:  desktopprotocol.Version,
			Kind:     desktopprotocol.KindHello,
			Channel:  desktopprotocol.ChannelControl,
			TargetID: registry.RuntimeBinding().TargetID,
			Payload:  helloPayload,
		},
	}); err != nil {
		t.Fatal(err)
	}
	if network, ok := rejected.(net.Conn); ok {
		_ = network.SetReadDeadline(time.Now().Add(time.Second))
	}
	response, err := readWireFrame(rejected)
	if err != nil {
		t.Fatal(err)
	}
	if response.Envelope.Kind != desktopprotocol.KindHandshake ||
		response.Envelope.Error == nil ||
		response.Envelope.Error.Code != desktopprotocol.ErrorUnavailable ||
		!response.Envelope.Error.Retryable ||
		response.Auth != "" ||
		response.Envelope.SessionID != "" {
		t.Fatalf("capacity rejection was not credential-free and structured: %#v", response.Envelope)
	}
	_ = stream.Close()
	_ = control.Close()
	waitSessionReleased(t, registry, binding, credential)
	fresh, _, _ := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer fresh.Close()
}

func TestStreamDisconnectCleansSessionSubscriptions(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry := testRegistry(t)
	activityStream := activity.NewStream()
	server, err := Start(t.Context(), Options{
		Root: root, Registry: registry, Streams: StreamSources{Activity: activityStream},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()

	var bootstrap string
	if err := server.IssueBootstrap(func(secret string, _ time.Time) error {
		bootstrap = secret
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, credential := openControlSession(t, endpoint, registry.RuntimeBinding(), bootstrap)
	defer control.Close()
	stream := attachChannel(t, endpoint, binding, credential, desktopprotocol.ChannelStream)
	payload, _ := json.Marshal(SubscribePayload{SnapshotLimit: 4})
	subscriptionID := desktopprotocol.SubscriptionID("sub_aaaaaaaaaaaaaaaa")
	if err := writeWireFrame(stream, wireFrame{Envelope: desktopprotocol.Envelope{
		Version: binding.Version, Kind: desktopprotocol.KindSubscribe, Channel: desktopprotocol.ChannelStream,
		RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
		SubscriptionID: subscriptionID, Name: StreamActivity, Payload: payload,
	}}); err != nil {
		t.Fatal(err)
	}
	if _, err := readWireFrame(stream); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Second)
	for server.subscriptions.count(binding.SessionID) != 1 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if count := server.subscriptions.count(binding.SessionID); count != 1 {
		t.Fatalf("subscriptions before disconnect=%d", count)
	}
	if err := stream.Close(); err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(time.Second)
	for server.subscriptions.count(binding.SessionID) != 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if count := server.subscriptions.count(binding.SessionID); count != 0 {
		t.Fatalf("subscriptions after disconnect=%d", count)
	}
}

func TestControlChannelQueriesBoundedRuntimeLogs(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry := testRegistry(t)
	journal, err := runtimeevent.NewJournal(root, runtimeevent.Options{})
	if err != nil {
		t.Fatal(err)
	}
	binding := registry.RuntimeBinding()
	for sequence := uint64(1); sequence <= 3; sequence++ {
		if err := journal.Append(runtimeevent.Event{
			Sequence: sequence, Time: time.Now().UTC(), RunID: string(binding.RunID),
			Level: "info", Kind: "info", Name: "desktop.logs.test", Message: "entry",
		}); err != nil {
			t.Fatal(err)
		}
	}
	server, err := Start(t.Context(), Options{
		Root: root, Registry: registry, Streams: StreamSources{Journal: journal},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	var bootstrap string
	if err := server.IssueBootstrap(func(secret string, _ time.Time) error {
		bootstrap = secret
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, sessionBinding, _ := openControlSession(t, endpoint, binding, bootstrap)
	defer control.Close()

	payload, _ := json.Marshal(LogsQueryRequest{Limit: 2})
	requestID := desktopprotocol.RequestID("req_4444444444444444")
	if err := writeWireFrame(control, wireFrame{Envelope: desktopprotocol.Envelope{
		Version: sessionBinding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
		RuntimeID: sessionBinding.RuntimeID, RunID: sessionBinding.RunID, TargetID: sessionBinding.TargetID, SessionID: sessionBinding.SessionID,
		RequestID: requestID, Name: LogsQueryRequestName, Payload: payload,
	}}); err != nil {
		t.Fatal(err)
	}
	response, err := readWireFrame(control)
	if err != nil {
		t.Fatal(err)
	}
	if response.Envelope.Error != nil {
		t.Fatalf("logs query error=%#v", response.Envelope.Error)
	}
	var result LogsQueryResult
	if err := json.Unmarshal(response.Envelope.Payload, &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Events) != 2 || !result.HasMore || result.NextCursor == "" ||
		len(response.Envelope.Payload) > desktopprotocol.MaxPayloadBytes {
		t.Fatalf("logs result=%#v bytes=%d", result, len(response.Envelope.Payload))
	}
}

func TestStreamChannelSnapshotLiveUnsubscribeAndControlIsolation(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry := testRegistry(t)
	activityStream := activity.NewStream()
	activityStream.Publish(activity.Event{Kind: string(activity.EventBackground), Message: "before"})
	server, err := Start(t.Context(), Options{
		Root: root, Registry: registry, Streams: StreamSources{Activity: activityStream},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()

	var bootstrap string
	if err := server.IssueBootstrap(func(secret string, _ time.Time) error {
		bootstrap = secret
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, credential := openControlSession(t, endpoint, registry.RuntimeBinding(), bootstrap)
	defer control.Close()
	stream := attachChannel(t, endpoint, binding, credential, desktopprotocol.ChannelStream)
	defer stream.Close()

	subscriptionID := desktopprotocol.SubscriptionID("sub_0123456789abcdef")
	payload, _ := json.Marshal(SubscribePayload{SnapshotLimit: 10})
	if err := writeWireFrame(stream, wireFrame{Envelope: desktopprotocol.Envelope{
		Version: binding.Version, Kind: desktopprotocol.KindSubscribe, Channel: desktopprotocol.ChannelStream,
		RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
		SubscriptionID: subscriptionID, Name: StreamActivity, Payload: payload,
	}}); err != nil {
		t.Fatal(err)
	}
	first, err := readWireFrame(stream)
	if err != nil {
		t.Fatal(err)
	}
	if first.Envelope.Kind != desktopprotocol.KindEventBatch {
		t.Fatalf("snapshot frame=%#v", first.Envelope)
	}
	var snapshot EventBatchPayload
	if err := json.Unmarshal(first.Envelope.Payload, &snapshot); err != nil {
		t.Fatal(err)
	}
	if !snapshot.Snapshot || snapshot.LatestSequence != 1 || len(snapshot.Events) != 1 {
		t.Fatalf("snapshot=%#v", snapshot)
	}

	activityStream.Publish(activity.Event{Kind: string(activity.EventBackground), Message: "after"})
	if network, ok := stream.(net.Conn); ok {
		_ = network.SetReadDeadline(time.Now().Add(time.Second))
		defer network.SetReadDeadline(time.Time{})
	}
	live, err := readWireFrame(stream)
	if err != nil {
		t.Fatal(err)
	}
	if live.Envelope.Kind != desktopprotocol.KindEventBatch {
		t.Fatalf("live frame=%#v", live.Envelope)
	}
	var batch EventBatchPayload
	if err := json.Unmarshal(live.Envelope.Payload, &batch); err != nil {
		t.Fatal(err)
	}
	if batch.Snapshot || len(batch.Events) != 1 || batch.FirstSequence != 2 || batch.LastSequence != 2 {
		t.Fatalf("live batch=%#v", batch)
	}

	for index := 0; index < 2048; index++ {
		activityStream.Publish(activity.Event{
			Kind: string(activity.EventBackground), Message: strings.Repeat("x", 1024),
		})
	}
	if network, ok := control.(net.Conn); ok {
		_ = network.SetDeadline(time.Now().Add(time.Second))
		defer network.SetDeadline(time.Time{})
	}
	if err := writeWireFrame(control, wireFrame{Envelope: heartbeatEnvelope(binding, desktopprotocol.ChannelControl)}); err != nil {
		t.Fatal(err)
	}
	heartbeat, err := readWireFrame(control)
	if err != nil {
		t.Fatal(err)
	}
	if heartbeat.Envelope.Kind != desktopprotocol.KindHeartbeat {
		t.Fatalf("control heartbeat=%#v", heartbeat.Envelope)
	}

	if err := writeWireFrame(stream, wireFrame{Envelope: desktopprotocol.Envelope{
		Version: binding.Version, Kind: desktopprotocol.KindUnsubscribe, Channel: desktopprotocol.ChannelStream,
		RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
		SubscriptionID: subscriptionID,
	}}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Second)
	for server.subscriptions.count(binding.SessionID) != 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if count := server.subscriptions.count(binding.SessionID); count != 0 {
		t.Fatalf("subscriptions after unsubscribe=%d", count)
	}
}

func TestControlChannelInvokesCanonicalOperationsAndPublishesInventory(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry := testRegistry(t)
	dispatcher := &fakeOperationDispatcher{bound: map[capability.ID]bool{
		capability.StatusOverview: true,
	}}
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()

	var bootstrap string
	if err := server.IssueBootstrap(func(secret string, _ time.Time) error {
		bootstrap = secret
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, _ := openControlSession(t, endpoint, registry.RuntimeBinding(), bootstrap)
	defer control.Close()

	inventoryID := desktopprotocol.RequestID("req_1111111111111111")
	if err := writeWireFrame(control, wireFrame{Envelope: desktopprotocol.Envelope{
		Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
		RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
		RequestID: inventoryID, Name: OperationInventoryRequest,
	}}); err != nil {
		t.Fatal(err)
	}
	inventoryResponse, err := readWireFrame(control)
	if err != nil {
		t.Fatal(err)
	}
	if inventoryResponse.Envelope.Error != nil {
		t.Fatalf("inventory error=%#v", inventoryResponse.Envelope.Error)
	}
	var catalog OperationCatalogPage
	if err := json.Unmarshal(inventoryResponse.Envelope.Payload, &catalog); err != nil {
		t.Fatal(err)
	}
	if len(catalog.Operations) == 0 || catalog.Total < len(catalog.Operations) ||
		(catalog.Total > len(catalog.Operations) && catalog.NextOffset == 0) {
		t.Fatalf("catalog page=%#v", catalog)
	}

	requestID := desktopprotocol.RequestID("req_2222222222222222")
	payload, _ := json.Marshal(InvokePayload{})
	if err := writeWireFrame(control, wireFrame{Envelope: desktopprotocol.Envelope{
		Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
		RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
		RequestID: requestID, Name: string(capability.StatusOverview), Payload: payload,
	}}); err != nil {
		t.Fatal(err)
	}
	response, err := readWireFrame(control)
	if err != nil {
		t.Fatal(err)
	}
	if response.Envelope.RequestID != requestID || response.Envelope.Error != nil {
		t.Fatalf("operation response=%#v", response.Envelope)
	}
	var value map[string]any
	if err := json.Unmarshal(response.Envelope.Payload, &value); err != nil {
		t.Fatal(err)
	}
	if value["operation"] != string(capability.StatusOverview) {
		t.Fatalf("operation response payload=%#v", value)
	}
	dispatcher.mu.Lock()
	defer dispatcher.mu.Unlock()
	if len(dispatcher.calls) != 1 || dispatcher.calls[0].Operation != capability.StatusOverview ||
		len(dispatcher.ifaces) != 1 || dispatcher.ifaces[0] != application.OperationInterfaceDesktop {
		t.Fatalf("canonical dispatch calls=%#v interfaces=%#v", dispatcher.calls, dispatcher.ifaces)
	}
}

func TestControlChannelCancelInterruptsInFlightCanonicalOperation(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry := testRegistry(t)
	dispatcher := &fakeOperationDispatcher{
		bound:   map[capability.ID]bool{capability.StatusOverview: true},
		block:   true,
		started: make(chan struct{}),
	}
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	var bootstrap string
	if err := server.IssueBootstrap(func(secret string, _ time.Time) error {
		bootstrap = secret
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, _ := openControlSession(t, endpoint, registry.RuntimeBinding(), bootstrap)
	defer control.Close()
	requestID := desktopprotocol.RequestID("req_3333333333333333")
	payload, _ := json.Marshal(InvokePayload{})
	request := desktopprotocol.Envelope{
		Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
		RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
		RequestID: requestID, Name: string(capability.StatusOverview), Payload: payload,
	}
	if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-dispatcher.started:
	case <-time.After(time.Second):
		t.Fatal("canonical operation did not start")
	}
	cancel := request
	cancel.Kind = desktopprotocol.KindCancel
	cancel.Name = ""
	cancel.Payload = nil
	if err := writeWireFrame(control, wireFrame{Envelope: cancel}); err != nil {
		t.Fatal(err)
	}
	if network, ok := control.(net.Conn); ok {
		_ = network.SetReadDeadline(time.Now().Add(time.Second))
	}
	response, err := readWireFrame(control)
	if err != nil {
		t.Fatal(err)
	}
	if response.Envelope.RequestID != requestID || response.Envelope.Error == nil ||
		response.Envelope.Error.Code != desktopprotocol.ErrorCancelled {
		t.Fatalf("cancel response=%#v", response.Envelope)
	}
}

func TestServerPublishesPrivateDiscoveryAndIndependentChannels(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	t.Setenv("WSL_DISTRO_NAME", "Ubuntu")
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, EnableWSLLoopback: true})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()

	discovery, err := LoadDiscoveryAt(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(discovery.Endpoints) != 2 {
		t.Fatalf("endpoints=%d want=2", len(discovery.Endpoints))
	}
	unixEndpoint := endpointByKind(t, discovery, EndpointUnixSocket)
	wslEndpoint := endpointByKind(t, discovery, EndpointWSLTCP)

	assertMode(t, filepath.Dir(unixEndpoint.Address), 0700)
	assertMode(t, unixEndpoint.Address, 0600)
	assertMode(t, PathAt(root), 0600)

	host, _, err := net.SplitHostPort(wslEndpoint.Address)
	if err != nil {
		t.Fatal(err)
	}
	if ip := net.ParseIP(strings.Trim(host, "[]")); ip == nil || !ip.IsLoopback() {
		t.Fatalf("WSL endpoint is not loopback: %s", wslEndpoint.Address)
	}

	var bootstrap string
	if err := server.IssueBootstrap(func(secret string, _ time.Time) error {
		bootstrap = secret
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	control, binding, credential := openControlSession(t, unixEndpoint, registry.RuntimeBinding(), bootstrap)
	defer control.Close()
	stream := attachChannel(t, wslEndpoint, binding, credential, desktopprotocol.ChannelStream)
	defer stream.Close()

	info, err := registry.Authenticate(binding, credential)
	if err != nil {
		t.Fatal(err)
	}
	if !info.ControlAttached || !info.StreamAttached {
		t.Fatalf("channel attachment drifted: %#v", info)
	}

	discoveryBytes, err := os.ReadFile(PathAt(root))
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{bootstrap, credential} {
		if secret != "" && strings.Contains(string(discoveryBytes), secret) {
			t.Fatalf("discovery leaked credential %q", secret)
		}
	}

	floodDone := make(chan struct{})
	go func() {
		defer close(floodDone)
		for range 4096 {
			if err := writeWireFrame(stream, wireFrame{Envelope: heartbeatEnvelope(binding, desktopprotocol.ChannelStream)}); err != nil {
				return
			}
		}
	}()

	controlNet, ok := control.(net.Conn)
	if !ok {
		t.Fatal("unix control connection is not a net.Conn")
	}
	if err := controlNet.SetDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := writeWireFrame(control, wireFrame{Envelope: heartbeatEnvelope(binding, desktopprotocol.ChannelControl)}); err != nil {
		t.Fatal(err)
	}
	response, err := readWireFrame(control)
	if err != nil {
		t.Fatal(err)
	}
	if response.Envelope.Kind != desktopprotocol.KindHeartbeat || response.Envelope.Channel != desktopprotocol.ChannelControl {
		t.Fatalf("unexpected control heartbeat: %#v", response.Envelope)
	}
	_ = controlNet.SetDeadline(time.Time{})

	_ = stream.Close()
	waitSessionChannels(t, registry, binding, credential, true, false)
	_ = control.Close()
	waitSessionReleased(t, registry, binding, credential)

	select {
	case <-floodDone:
	case <-time.After(time.Second):
		t.Fatal("stream writer did not stop after connection close")
	}
}

func TestWSLLoopbackRequiresWSLEnvironment(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	t.Setenv("WSL_DISTRO_NAME", "")
	t.Setenv("WSL_INTEROP", "")
	registry := testRegistry(t)
	if _, err := Start(t.Context(), Options{Root: root, Registry: registry, EnableWSLLoopback: true}); err == nil ||
		!strings.Contains(err.Error(), "inside WSL") {
		t.Fatalf("native Linux unexpectedly accepted WSL loopback: %v", err)
	}
}

func TestLauncherCrashRestartKeepsRuntimeAndAllowsFreshSession(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	runtimeBefore := registry.RuntimeBinding()
	generationBefore := server.Discovery().Generation

	bootstrap := issueServerBootstrap(t, server)
	control, binding, credential := openControlSession(t, endpoint, runtimeBefore, bootstrap)
	stream := attachChannel(t, endpoint, binding, credential, desktopprotocol.ChannelStream)
	waitSessionChannels(t, registry, binding, credential, true, true)

	if err := stream.Close(); err != nil {
		t.Fatal(err)
	}
	waitSessionChannels(t, registry, binding, credential, true, false)
	stream = attachChannel(t, endpoint, binding, credential, desktopprotocol.ChannelStream)
	waitSessionChannels(t, registry, binding, credential, true, true)

	if err := control.Close(); err != nil {
		t.Fatal(err)
	}
	waitSessionChannels(t, registry, binding, credential, false, true)
	control = attachChannel(t, endpoint, binding, credential, desktopprotocol.ChannelControl)
	waitSessionChannels(t, registry, binding, credential, true, true)

	_ = control.Close()
	_ = stream.Close()
	waitSessionReleased(t, registry, binding, credential)
	if got := registry.RuntimeBinding(); got != runtimeBefore {
		t.Fatalf("launcher disconnect changed runtime binding: got=%#v want=%#v", got, runtimeBefore)
	}
	if server.Discovery().Generation != generationBefore {
		t.Fatalf("launcher disconnect changed server generation: %q != %q", server.Discovery().Generation, generationBefore)
	}

	freshBootstrap := issueServerBootstrap(t, server)
	freshControl, freshBinding, freshCredential := openControlSession(t, endpoint, runtimeBefore, freshBootstrap)
	defer freshControl.Close()
	freshStream := attachChannel(t, endpoint, freshBinding, freshCredential, desktopprotocol.ChannelStream)
	defer freshStream.Close()
	if freshBinding.SessionID == binding.SessionID || freshCredential == credential {
		t.Fatalf("launcher restart reused session material: old=%#v new=%#v", binding, freshBinding)
	}
	if freshBinding.RuntimeID != binding.RuntimeID || freshBinding.RunID != binding.RunID || freshBinding.TargetID != binding.TargetID {
		t.Fatalf("launcher restart changed runtime identity: old=%#v new=%#v", binding, freshBinding)
	}
}

func TestRuntimeRestartInvalidatesOldSessionAcrossTransportGeneration(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry := testRegistry(t)
	first, err := Start(t.Context(), Options{Root: root, Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	firstEndpoint := endpointByKind(t, first.Discovery(), EndpointUnixSocket)
	oldBootstrap := issueServerBootstrap(t, first)
	oldControl, oldBinding, oldCredential := openControlSession(t, firstEndpoint, registry.RuntimeBinding(), oldBootstrap)
	oldStream := attachChannel(t, firstEndpoint, oldBinding, oldCredential, desktopprotocol.ChannelStream)
	oldGeneration := first.Discovery().Generation
	_ = oldControl.Close()
	_ = oldStream.Close()
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}

	replacement := desktopprotocol.RuntimeBinding{
		Version:   desktopprotocol.Version,
		RuntimeID: desktopprotocol.RuntimeID("inst_fedcba9876543210fedcba9876543210"),
		RunID:     desktopprotocol.RunID("run_fedcba9876543210"),
		TargetID:  oldBinding.TargetID,
	}
	if err := registry.ReplaceRuntime(replacement.RuntimeID, replacement.RunID, replacement.TargetID); err != nil {
		t.Fatal(err)
	}
	second, err := Start(t.Context(), Options{Root: root, Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	if second.Discovery().Generation == oldGeneration {
		t.Fatal("runtime restart reused desktop discovery generation")
	}
	secondEndpoint := endpointByKind(t, second.Discovery(), EndpointUnixSocket)
	stale, err := DialEndpoint(t.Context(), secondEndpoint)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeWireFrame(stale, wireFrame{Auth: oldCredential, Envelope: heartbeatEnvelope(oldBinding, desktopprotocol.ChannelControl)}); err != nil {
		_ = stale.Close()
		t.Fatal(err)
	}
	if conn, ok := stale.(net.Conn); ok {
		_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	}
	if _, err := readWireFrame(stale); err == nil {
		_ = stale.Close()
		t.Fatal("stale runtime session unexpectedly reattached after runtime restart")
	}
	_ = stale.Close()

	freshBootstrap := issueServerBootstrap(t, second)
	control, binding, credential := openControlSession(t, secondEndpoint, replacement, freshBootstrap)
	defer control.Close()
	stream := attachChannel(t, secondEndpoint, binding, credential, desktopprotocol.ChannelStream)
	defer stream.Close()
	if binding.RuntimeID != replacement.RuntimeID || binding.RunID != replacement.RunID || binding.TargetID != replacement.TargetID {
		t.Fatalf("fresh session bound to wrong runtime: %#v", binding)
	}
}

func TestUnauthenticatedConnectionIsRejected(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)

	conn, err := DialEndpoint(t.Context(), endpoint)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	hello := testHello(registry.RuntimeBinding().TargetID)
	payload, err := json.Marshal(hello)
	if err != nil {
		t.Fatal(err)
	}
	envelope := desktopprotocol.Envelope{
		Version:  desktopprotocol.Version,
		Kind:     desktopprotocol.KindHello,
		Channel:  desktopprotocol.ChannelControl,
		TargetID: registry.RuntimeBinding().TargetID,
		Payload:  payload,
	}
	if err := writeWireFrame(conn, wireFrame{Auth: "invalid-bootstrap", Envelope: envelope}); err != nil {
		t.Fatal(err)
	}
	if network, ok := conn.(net.Conn); ok {
		_ = network.SetReadDeadline(time.Now().Add(time.Second))
	}
	if _, err := readWireFrame(conn); err == nil {
		t.Fatal("unauthenticated desktop connection unexpectedly received a response")
	}
	if registry.SessionCount() != 0 {
		t.Fatalf("unauthenticated connection created sessions: %d", registry.SessionCount())
	}
}

func TestUnixSocketStaleRecoveryAndActiveProtection(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	dir := filepath.Join(root, "state", "desktop")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "runtime.sock")
	address := &net.UnixAddr{Name: path, Net: "unix"}

	stale, err := net.ListenUnix("unix", address)
	if err != nil {
		t.Fatal(err)
	}
	stale.SetUnlinkOnClose(false)
	if err := stale.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(path); err != nil {
		t.Fatalf("stale socket artifact missing: %v", err)
	}

	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry})
	if err != nil {
		t.Fatalf("stale socket was not recovered: %v", err)
	}
	if err := server.Close(); err != nil {
		t.Fatal(err)
	}

	active, err := net.ListenUnix("unix", address)
	if err != nil {
		t.Fatal(err)
	}
	active.SetUnlinkOnClose(false)
	defer func() {
		_ = active.Close()
		_ = os.Remove(path)
	}()
	if _, err := Start(t.Context(), Options{Root: root, Registry: registry}); err == nil || !strings.Contains(err.Error(), "already active") {
		t.Fatalf("active socket was not protected: %v", err)
	}
	if _, err := os.Lstat(path); err != nil {
		t.Fatalf("active socket was removed: %v", err)
	}

	_ = active.Close()
	_ = os.Remove(path)
	if err := os.WriteFile(path, []byte("sentinel"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Start(t.Context(), Options{Root: root, Registry: registry}); err == nil || !strings.Contains(err.Error(), "not a socket") {
		t.Fatalf("regular file was not protected: %v", err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "sentinel" {
		t.Fatalf("regular file changed: %q", data)
	}
}

func TestDiscoveryCleanupPreservesReplacementGeneration(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	replacement := server.Discovery()
	replacement.Generation = "replacement-generation"
	replacement.UpdatedAt = replacement.UpdatedAt.Add(time.Second)
	if err := writeDiscovery(PathAt(root), replacement); err != nil {
		t.Fatal(err)
	}
	if err := server.Close(); err != nil {
		t.Fatal(err)
	}
	current, err := LoadDiscoveryAt(root)
	if err != nil {
		t.Fatal(err)
	}
	if current.Generation != replacement.Generation {
		t.Fatalf("replacement discovery removed or changed: %#v", current)
	}
}

func openControlSession(t *testing.T, endpoint Endpoint, runtime desktopprotocol.RuntimeBinding, bootstrap string) (io.ReadWriteCloser, desktopprotocol.SessionBinding, string) {
	t.Helper()
	conn, err := DialEndpoint(t.Context(), endpoint)
	if err != nil {
		t.Fatal(err)
	}
	hello := testHello(runtime.TargetID)
	payload, err := json.Marshal(hello)
	if err != nil {
		_ = conn.Close()
		t.Fatal(err)
	}
	if err := writeWireFrame(conn, wireFrame{Auth: bootstrap, Envelope: desktopprotocol.Envelope{
		Version:  desktopprotocol.Version,
		Kind:     desktopprotocol.KindHello,
		Channel:  desktopprotocol.ChannelControl,
		TargetID: runtime.TargetID,
		Payload:  payload,
	}}); err != nil {
		_ = conn.Close()
		t.Fatal(err)
	}
	response, err := readWireFrame(conn)
	if err != nil {
		_ = conn.Close()
		t.Fatal(err)
	}
	if response.Envelope.Kind != desktopprotocol.KindHandshake || response.Auth == "" {
		_ = conn.Close()
		t.Fatalf("unexpected handshake response: %#v", response)
	}
	binding := bindingFromEnvelope(response.Envelope)
	return conn, binding, response.Auth
}

func issueServerBootstrap(t *testing.T, server *Server) string {
	t.Helper()
	var secret string
	if err := server.IssueBootstrap(func(value string, expiresAt time.Time) error {
		if value == "" || expiresAt.IsZero() {
			return errors.New("invalid desktop bootstrap delivery")
		}
		secret = value
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return secret
}

func attachChannel(t *testing.T, endpoint Endpoint, binding desktopprotocol.SessionBinding, credential string, role desktopprotocol.ChannelRole) io.ReadWriteCloser {
	t.Helper()
	conn, err := DialEndpoint(t.Context(), endpoint)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeWireFrame(conn, wireFrame{Auth: credential, Envelope: heartbeatEnvelope(binding, role)}); err != nil {
		_ = conn.Close()
		t.Fatal(err)
	}
	response, err := readWireFrame(conn)
	if err != nil {
		_ = conn.Close()
		t.Fatal(err)
	}
	if response.Envelope.Kind != desktopprotocol.KindHeartbeat || response.Envelope.Channel != role {
		_ = conn.Close()
		t.Fatalf("unexpected attach response: %#v", response.Envelope)
	}
	return conn
}

func testRegistry(t *testing.T) *desktopprotocol.Registry {
	t.Helper()
	runtimeID := desktopprotocol.RuntimeID("inst_0123456789abcdef0123456789abcdef")
	targetID := desktopprotocol.TargetID("target_0123456789abcdef")
	registry, err := desktopprotocol.NewRegistry(desktopprotocol.RegistryOptions{
		RuntimeID: runtimeID,
		RunID:     desktopprotocol.RunID("run_0123456789abcdef"),
		TargetID:  targetID,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(registry.Close)
	return registry
}

func testHello(targetID desktopprotocol.TargetID) desktopprotocol.Hello {
	return desktopprotocol.Hello{
		SupportedVersions: []int{desktopprotocol.Version},
		TargetID:          targetID,
		Host: desktopprotocol.HostCapabilities{
			Engine:      "test-webview",
			ProfileID:   desktopprotocol.ProfileID("profile_0123456789abcdef"),
			MaxSurfaces: 4,
			Surface: desktopprotocol.SurfaceCapabilities{
				Navigate: true,
				Evaluate: true,
				Close:    true,
			},
		},
	}
}

func endpointByKind(t *testing.T, discovery Discovery, kind EndpointKind) Endpoint {
	t.Helper()
	for _, endpoint := range discovery.Endpoints {
		if endpoint.Kind == kind {
			return endpoint
		}
	}
	t.Fatalf("endpoint %s not found in %#v", kind, discovery.Endpoints)
	return Endpoint{}
}

func assertMode(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := info.Mode().Perm(); got != want {
		t.Fatalf("%s mode=%#o want=%#o", path, got, want)
	}
}

func waitSessionChannels(t *testing.T, registry *desktopprotocol.Registry, binding desktopprotocol.SessionBinding, credential string, control, stream bool) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		info, err := registry.Authenticate(binding, credential)
		if err == nil && info.ControlAttached == control && info.StreamAttached == stream {
			return
		}
		time.Sleep(time.Millisecond)
	}
	info, err := registry.Authenticate(binding, credential)
	if err != nil {
		t.Fatal(err)
	}
	t.Fatalf("channel state=%#v want control=%t stream=%t", info, control, stream)
}

func waitSessionReleased(t *testing.T, registry *desktopprotocol.Registry, binding desktopprotocol.SessionBinding, credential string) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		_, err := registry.Authenticate(binding, credential)
		if desktopprotocol.IsErrorCode(err, desktopprotocol.ErrorUnauthenticated) && registry.SessionCount() == 0 {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("Desktop session was not released after both channels closed; remaining=%d", registry.SessionCount())
}

func TestEndpointValidationRejectsPublicWSLAddress(t *testing.T) {
	endpoint := Endpoint{
		Kind:     EndpointWSLTCP,
		Address:  "0.0.0.0:1234",
		Ready:    true,
		Channels: []desktopprotocol.ChannelRole{desktopprotocol.ChannelControl, desktopprotocol.ChannelStream},
	}
	if err := endpoint.Validate(); err == nil {
		t.Fatal("public WSL address unexpectedly valid")
	}
}

func TestReadWireFrameRejectsOversizedCredential(t *testing.T) {
	frame := wireFrame{
		Auth: strings.Repeat("x", desktopprotocol.MaxCredentialBytes+1),
		Envelope: desktopprotocol.Envelope{
			Version: desktopprotocol.Version,
			Kind:    desktopprotocol.KindHello,
			Channel: desktopprotocol.ChannelControl,
		},
	}
	if err := writeWireFrame(io.Discard, frame); err == nil {
		t.Fatal("oversized credential unexpectedly encoded")
	}
}

func TestDialEndpointRejectsInvalidMetadata(t *testing.T) {
	_, err := DialEndpoint(context.Background(), Endpoint{})
	if err == nil {
		t.Fatal("invalid endpoint unexpectedly dialed")
	}
	if errors.Is(err, context.Canceled) {
		t.Fatalf("unexpected dial error: %v", err)
	}
}
