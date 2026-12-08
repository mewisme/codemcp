package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"runtime"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/idgen"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/runtime/statussync"
	"go.mewis.me/codemcp/internal/version"
)

const (
	maxOpenConnections = 64
	// An abandoned TCP/Unix channel must not hold one of the bounded
	// connection slots indefinitely if its peer disappears without EOF.
	// Healthy desktop clients send heartbeats well within this window.
	desktopChannelReadTimeout = 2 * desktopprotocol.DefaultHeartbeatTimeout
	// A misbehaving operation must not keep a dead control connection in the
	// 64-slot transport pool forever after its request context is cancelled.
	desktopRequestDrainTimeout = desktopprotocol.DefaultRequestTimeout
)

// Keep stale sessions from exhausting the registry when a desktop disappears
// without completing its channel shutdown handshake.
const desktopSessionSweepInterval = time.Second

type transportListener interface {
	Accept() (io.ReadWriteCloser, error)
	Close() error
	Endpoint() Endpoint
}

type Options struct {
	TargetInspector   TargetInspector
	Setup             SetupWorkflow
	AgentSurfaces     *AgentSurfaceRegistry
	Root              string
	Registry          *desktopprotocol.Registry
	Operations        OperationDispatcher
	StatusHub         *statussync.Hub
	StatusScope       func(context.Context) (statussync.Scope, error)
	ComponentAction   ComponentActionHandler
	Streams           StreamSources
	EnableWSLLoopback bool
}

type Server struct {
	targetInspector TargetInspector
	setup           SetupWorkflow
	agentSurfaces   *AgentSurfaceRegistry
	callbacks       *desktopCallbackBroker
	webSurfaces     *WebSurfaceBridge
	notifications   *DesktopNotificationBridge
	registry        *desktopprotocol.Registry
	operations      OperationDispatcher
	statusHub       *statussync.Hub
	statusScope     func(context.Context) (statussync.Scope, error)
	componentAction ComponentActionHandler
	statusSlots     chan struct{}
	streams         StreamSources
	subscriptions   *desktopSubscriptionRegistry
	discoveryPath   string
	discovery       Discovery
	listeners       []transportListener
	ctx             context.Context
	cancel          context.CancelFunc
	semaphore       chan struct{}
	closeOnce       sync.Once
	wg              sync.WaitGroup
	streamWG        sync.WaitGroup
	connMu          sync.Mutex
	conns           map[io.ReadWriteCloser]struct{}
	transferOnce    sync.Once
	transfers       *desktopTransferManager
}

func Start(ctx context.Context, options Options) (*Server, error) {
	if options.Registry == nil {
		return nil, errors.New("desktop session registry is required")
	}
	root := strings.TrimSpace(options.Root)
	if root == "" {
		return nil, errors.New("desktop transport root is required")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	binding := options.Registry.RuntimeBinding()
	if (options.StatusHub == nil) != (options.StatusScope == nil) ||
		(options.StatusHub != nil && options.StatusHub.RunID() != string(binding.RunID)) {
		return nil, errors.New("desktop status sync authority is not bound to runtime")
	}
	if err := binding.RuntimeID.Validate(); err != nil {
		return nil, err
	}
	if err := binding.RunID.Validate(); err != nil {
		return nil, err
	}
	if err := binding.TargetID.Validate(); err != nil {
		return nil, err
	}

	native, err := listenNative(root, binding)
	if err != nil {
		return nil, err
	}
	listeners := []transportListener{native}
	cleanup := func() {
		for _, listener := range listeners {
			_ = listener.Close()
		}
	}
	if options.EnableWSLLoopback {
		if !wslLoopbackSupported() {
			cleanup()
			return nil, errors.New("WSL desktop loopback transport is only supported inside WSL")
		}
		bridge, bridgeErr := listenWSLLoopback()
		if bridgeErr != nil {
			cleanup()
			return nil, bridgeErr
		}
		listeners = append(listeners, bridge)
	}
	if err := ctx.Err(); err != nil {
		cleanup()
		return nil, err
	}

	serverCtx, cancel := context.WithCancel(ctx)
	agentSurfaces := options.AgentSurfaces
	if agentSurfaces == nil {
		agentSurfaces = NewAgentSurfaceRegistry()
	}
	callbacks := newDesktopCallbackBroker(options.Registry)
	webSurfaces := newWebSurfaceBridge(options.Streams.Agents, agentSurfaces, callbacks)
	notifications := newDesktopNotificationBridge(callbacks)
	callbacks.setLostHandler(webSurfaces.detachHost)
	server := &Server{
		targetInspector: options.TargetInspector,
		setup:           options.Setup,
		agentSurfaces:   agentSurfaces,
		callbacks:       callbacks,
		webSurfaces:     webSurfaces,
		notifications:   notifications,
		registry:        options.Registry,
		operations:      options.Operations,
		componentAction: options.ComponentAction,
		statusHub:       options.StatusHub,
		statusScope:     options.StatusScope,
		statusSlots:     make(chan struct{}, 32),
		streams:         options.Streams,
		subscriptions:   newDesktopSubscriptionRegistry(),
		discoveryPath:   PathAt(root),
		listeners:       listeners,
		ctx:             serverCtx,
		cancel:          cancel,
		semaphore:       make(chan struct{}, maxOpenConnections),
		conns:           map[io.ReadWriteCloser]struct{}{},
	}
	server.desktopTransferStore()
	server.wg.Add(1)
	go func() {
		defer server.wg.Done()
		ticker := time.NewTicker(desktopSessionSweepInterval)
		defer ticker.Stop()
		for {
			select {
			case <-serverCtx.Done():
				return
			case <-ticker.C:
				if serverCtx.Err() != nil {
					return
				}
				server.registry.Sweep(time.Now())
			}
		}
	}()
	server.wg.Add(1)
	go func() {
		defer server.wg.Done()
		ticker := time.NewTicker(desktopTransferSweepInterval)
		defer ticker.Stop()
		for {
			select {
			case <-serverCtx.Done():
				return
			case <-ticker.C:
				server.desktopTransferStore().sweep()
			}
		}
	}()
	server.discovery = Discovery{
		RuntimeVersion: version.Version,
		Platform:       runtime.GOOS,
		Arch:           runtime.GOARCH,
		Version:        DiscoveryVersion,
		Generation:     idgen.Must("desktop", 8),
		PID:            os.Getpid(),
		Protocol:       binding.Version,
		RuntimeID:      binding.RuntimeID,
		RunID:          binding.RunID,
		TargetID:       binding.TargetID,
		Ready:          true,
		UpdatedAt:      time.Now().UTC(),
	}
	for _, listener := range listeners {
		server.discovery.Endpoints = append(server.discovery.Endpoints, listener.Endpoint())
	}
	if err := writeDiscovery(server.discoveryPath, server.discovery); err != nil {
		// Background session/transfer sweepers are already running. Drain
		// them and close the WebSurface callback owner before returning.
		_ = server.Close()
		return nil, err
	}
	if err := serverCtx.Err(); err != nil {
		// A canceled runtime cannot advertise a ready Desktop link. The
		// generation-checked close also removes only our own discovery file.
		_ = server.Close()
		return nil, err
	}
	for _, listener := range listeners {
		server.wg.Add(1)
		go server.acceptLoop(listener)
	}
	return server, nil
}

func (server *Server) Discovery() Discovery {
	if server == nil {
		return Discovery{}
	}
	return server.discovery
}

func (server *Server) AgentSurfaces() *AgentSurfaceRegistry {
	if server == nil {
		return nil
	}
	return server.agentSurfaces
}

func (server *Server) WebSurfaces() *WebSurfaceBridge {
	if server == nil {
		return nil
	}
	return server.webSurfaces
}

func (server *Server) Notifications() *DesktopNotificationBridge {
	if server == nil {
		return nil
	}
	return server.notifications
}

func (server *Server) IssueBootstrap(deliver desktopprotocol.BootstrapDelivery) error {
	if server == nil || server.registry == nil {
		return errors.New("desktop transport server is unavailable")
	}
	return server.registry.IssueBootstrap(deliver)
}

func (server *Server) Close() error {
	if server == nil {
		return nil
	}
	var closeErr error
	server.closeOnce.Do(func() {
		server.cancel()
		for _, listener := range server.listeners {
			if err := listener.Close(); err != nil && closeErr == nil {
				closeErr = err
			}
		}
		server.connMu.Lock()
		connections := make([]io.ReadWriteCloser, 0, len(server.conns))
		for conn := range server.conns {
			connections = append(connections, conn)
		}
		server.connMu.Unlock()
		for _, conn := range connections {
			_ = conn.Close()
		}
		server.subscriptions.closeAll()
		server.webSurfaces.Close()
		server.callbacks.close()
		server.agentSurfaces.Close()
		server.wg.Wait()
		server.streamWG.Wait()
		server.desktopTransferStore().close()
		if data, err := os.ReadFile(server.discoveryPath); err == nil {
			var current Discovery
			if json.Unmarshal(data, &current) == nil && current.Generation == server.discovery.Generation {
				if err := os.Remove(server.discoveryPath); err != nil && !errors.Is(err, os.ErrNotExist) && closeErr == nil {
					closeErr = err
				}
			}
		}
	})
	return closeErr
}

func (server *Server) acceptLoop(listener transportListener) {
	defer server.wg.Done()
	for {
		conn, err := listener.Accept()
		if err != nil {
			select {
			case <-server.ctx.Done():
				return
			default:
				continue
			}
		}
		select {
		case server.semaphore <- struct{}{}:
			server.connMu.Lock()
			server.conns[conn] = struct{}{}
			server.connMu.Unlock()
			server.wg.Add(1)
			go func() {
				defer server.wg.Done()
				defer func() { <-server.semaphore }()
				defer func() {
					server.connMu.Lock()
					delete(server.conns, conn)
					server.connMu.Unlock()
				}()
				server.serveConnection(conn)
			}()
		default:
			_ = conn.Close()
		}
	}
}

func (server *Server) serveConnection(conn io.ReadWriteCloser) {
	defer conn.Close()
	handshakeDone := make(chan struct{})
	go func() {
		select {
		case <-time.After(desktopprotocol.DefaultHandshakeTimeout):
			_ = conn.Close()
		case <-handshakeDone:
		case <-server.ctx.Done():
			_ = conn.Close()
		}
	}()
	first, err := readWireFrame(conn)
	if err != nil {
		close(handshakeDone)
		return
	}

	var (
		binding    desktopprotocol.SessionBinding
		credential string
		role       desktopprotocol.ChannelRole
		lease      *desktopprotocol.ChannelLease
	)
	if first.Envelope.Kind == desktopprotocol.KindHello {
		if first.Envelope.Channel != desktopprotocol.ChannelControl || strings.TrimSpace(first.Auth) == "" {
			close(handshakeDone)
			return
		}
		var hello desktopprotocol.Hello
		if err := json.Unmarshal(first.Envelope.Payload, &hello); err != nil {
			close(handshakeDone)
			return
		}
		if _, err := server.registry.Handshake(server.ctx, first.Auth, hello, func(value desktopprotocol.SessionBinding, secret string) error {
			binding = value
			credential = secret
			return nil
		}); err != nil {
			// Capacity and stale-runtime failures should be distinguishable
			// from a broken socket. Never echo raw Go errors, ticket material
			// or the cause of an unauthenticated rejection.
			var rejection *desktopprotocol.ProtocolError
			switch {
			case desktopprotocol.IsErrorCode(err, desktopprotocol.ErrorUnavailable):
				rejection = &desktopprotocol.ProtocolError{Code: desktopprotocol.ErrorUnavailable, Message: "Desktop session temporarily unavailable", Retryable: true}
			case desktopprotocol.IsErrorCode(err, desktopprotocol.ErrorStaleSession):
				rejection = &desktopprotocol.ProtocolError{Code: desktopprotocol.ErrorStaleSession, Message: "Desktop runtime target changed", Stale: true}
			}
			if rejection != nil {
				_ = writeWireFrame(conn, wireFrame{Envelope: desktopprotocol.Envelope{
					Version: desktopprotocol.Version, Kind: desktopprotocol.KindHandshake,
					Channel: desktopprotocol.ChannelControl, Error: rejection,
				}})
			}
			close(handshakeDone)
			return
		}
		role = desktopprotocol.ChannelControl
		lease, err = server.registry.AttachChannel(binding, credential, role)
		if err != nil {
			_ = server.registry.CloseSession(binding, credential)
			close(handshakeDone)
			return
		}
		response := desktopprotocol.Envelope{
			Version:   binding.Version,
			Kind:      desktopprotocol.KindHandshake,
			Channel:   desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID,
			RunID:     binding.RunID,
			TargetID:  binding.TargetID,
			SessionID: binding.SessionID,
		}
		if err := writeWireFrame(conn, wireFrame{Auth: credential, Envelope: response}); err != nil {
			lease.Close()
			close(handshakeDone)
			return
		}
	} else {
		if first.Envelope.Kind != desktopprotocol.KindHeartbeat || strings.TrimSpace(first.Auth) == "" {
			close(handshakeDone)
			return
		}
		binding = bindingFromEnvelope(first.Envelope)
		credential = first.Auth
		role = first.Envelope.Channel
		lease, err = server.registry.AttachChannel(binding, credential, role)
		if err != nil {
			close(handshakeDone)
			return
		}
		if err := first.Envelope.ValidateBinding(binding); err != nil {
			lease.Close()
			close(handshakeDone)
			return
		}
		if err := server.registry.Heartbeat(binding, credential, role); err != nil {
			lease.Close()
			close(handshakeDone)
			return
		}
		if err := writeWireFrame(conn, wireFrame{Envelope: heartbeatEnvelope(binding, role)}); err != nil {
			lease.Close()
			close(handshakeDone)
			return
		}
	}
	close(handshakeDone)
	defer lease.Close()

	if role == desktopprotocol.ChannelControl {
		server.serveControl(conn, binding, credential)
		return
	}
	server.serveStream(conn, binding, credential)
}

func (server *Server) serveControl(conn io.ReadWriteCloser, binding desktopprotocol.SessionBinding, credential string) {
	ctx, cancel := context.WithCancel(server.ctx)
	writer := &lockedWriter{writer: conn}
	var requests sync.WaitGroup
	info, err := server.registry.Authenticate(binding, credential)
	if err != nil {
		cancel()
		return
	}
	if err := server.callbacks.attach(info, credential, writer, ctx); err != nil {
		cancel()
		return
	}
	server.webSurfaces.registerHost(info)
	defer func() {
		cancel()
		server.callbacks.detach(binding.SessionID, errors.New("desktop control channel disconnected"))
		if !waitDesktopRequests(&requests, desktopRequestDrainTimeout) {
			log.Print("desktop control request drain timed out; releasing disconnected transport slot")
		}
	}()
	for {
		frame, err := readDesktopChannelFrame(conn, desktopChannelReadTimeout)
		if err != nil {
			return
		}
		if frame.Auth != "" || frame.Envelope.Channel != desktopprotocol.ChannelControl {
			return
		}
		if err := frame.Envelope.ValidateBinding(binding); err != nil {
			return
		}
		switch frame.Envelope.Kind {
		case desktopprotocol.KindHeartbeat:
			if server.registry.Heartbeat(binding, credential, desktopprotocol.ChannelControl) != nil {
				return
			}
			if writer.Write(wireFrame{Envelope: heartbeatEnvelope(binding, desktopprotocol.ChannelControl)}) != nil {
				return
			}
		case desktopprotocol.KindCancel:
			_ = server.registry.CancelRequest(binding, credential, frame.Envelope.RequestID)
		case desktopprotocol.KindCallbackResponse:
			if server.callbacks.resolve(binding.SessionID, frame.Envelope) != nil {
				return
			}
		case desktopprotocol.KindRequest:
			// Interactive ChatGPT sign-in is allowed to remain pending while the
			// user authenticates inside the Desktop WebView. Other operations
			// retain the regular short protocol request deadline.
			requestTimeout := time.Duration(0)
			if frame.Envelope.Name == "integration.chatgpt-web.login" {
				requestTimeout = 11 * time.Minute
			}
			requestCtx, finish, err := server.registry.BeginRequestWithTimeout(ctx, binding, credential, frame.Envelope.RequestID, requestTimeout)
			if err != nil {
				if writer.Write(wireFrame{Envelope: responseEnvelope(binding, frame.Envelope.RequestID, protocolErrorFromDesktopProtocol(err), nil)}) != nil {
					return
				}
				continue
			}
			request := frame.Envelope
			requests.Add(1)
			go func() {
				defer requests.Done()
				defer finish()
				response := server.handleRequest(requestCtx, binding, request)
				_ = writer.Write(wireFrame{Envelope: response})
			}()
		case desktopprotocol.KindClose:
			// An explicit close terminates the authenticated logical
			// session, even if the peer's stream socket is still alive.
			// Unexpected channel loss remains reconnectable while the other
			// channel is attached.
			_ = server.registry.CloseSession(binding, credential)
			return
		default:
			return
		}
	}
}

func (server *Server) handleRequest(ctx context.Context, binding desktopprotocol.SessionBinding, request desktopprotocol.Envelope) desktopprotocol.Envelope {
	response := server.dispatchRequest(ctx, binding, request)
	if response.Error != nil {
		log.Printf("desktop request %q rejected: code=%s retryable=%t", request.Name, response.Error.Code, response.Error.Retryable)
	}
	return response
}

func (server *Server) dispatchRequest(ctx context.Context, binding desktopprotocol.SessionBinding, request desktopprotocol.Envelope) desktopprotocol.Envelope {
	if request.Name == string(capability.RuntimeServiceRestart) {
		return server.handleDesktopComponentAction(ctx, binding, request)
	}
	if request.Name == "runtime.status.sync" {
		return server.handleDesktopStatusSync(ctx, binding, request)
	}
	if request.Name == DesktopTransferOpenRequest || request.Name == DesktopTransferReadRequest || request.Name == DesktopTransferCancelRequest {
		return server.handleDesktopTransfer(ctx, binding, request)
	}
	if request.Name == TargetInspectRequest || request.Name == TargetPrepareRequest {
		value, err := server.handleTargetRequest(ctx, binding, request)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromApplication(err), nil)
		}
		payload, err := marshalPayload(value)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromDesktopProtocol(err), nil)
		}
		return responseEnvelope(binding, request.RequestID, nil, payload)
	}
	if request.Name == SetupInspectRequest || request.Name == SetupExecuteRequest || request.Name == SetupVerifyRequest {
		value, err := server.handleSetupRequest(ctx, binding, request)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromApplication(err), nil)
		}
		payload, err := marshalPayload(value)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromDesktopProtocol(err), nil)
		}
		return responseEnvelope(binding, request.RequestID, nil, payload)
	}
	if request.Name == OperationInventoryRequest {
		catalogRequest, err := decodeOperationCatalogRequest(request.Payload)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromApplication(err), nil)
		}
		payload, err := marshalPayload(buildOperationCatalogPage(server.catalogDispatcher(), server.streams, catalogRequest))
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromDesktopProtocol(err), nil)
		}
		return responseEnvelope(binding, request.RequestID, nil, payload)
	}
	if request.Name == LogsQueryRequestName {
		value, err := queryDesktopLogs(ctx, server.streams.Journal, string(binding.RunID), request.Payload)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromApplication(err), nil)
		}
		payload, err := marshalPayload(value)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromDesktopProtocol(err), nil)
		}
		return responseEnvelope(binding, request.RequestID, nil, payload)
	}
	if request.Name == LogsReadRequestName {
		value, err := readDesktopLogs(ctx, server.streams.Journal, string(binding.RunID), request.Payload)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromApplication(err), nil)
		}
		payload, err := marshalPayload(value)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromDesktopProtocol(err), nil)
		}
		return responseEnvelope(binding, request.RequestID, nil, payload)
	}
	if request.Name == DesktopTunnelCredentialSetRequest {
		value, err := dispatchDesktopTunnelCredentialSet(ctx, server.operations, request.Payload)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromApplication(err), nil)
		}
		payload, err := marshalPayload(value)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromDesktopProtocol(err), nil)
		}
		return responseEnvelope(binding, request.RequestID, nil, payload)
	}
	if request.Name == "desktop.llm.credential.set" {
		value, err := dispatchDesktopLLMCredentialSet(ctx, server.operations, request.Payload)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromApplication(err), nil)
		}
		payload, err := marshalPayload(value)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromDesktopProtocol(err), nil)
		}
		return responseEnvelope(binding, request.RequestID, nil, payload)
	}
	if request.Name == ProtectedTelegramSetupRequest {
		value, err := dispatchDesktopTelegramSetup(ctx, server.operations, request.Payload)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromApplication(err), nil)
		}
		payload, err := marshalPayload(value)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromDesktopProtocol(err), nil)
		}
		return responseEnvelope(binding, request.RequestID, nil, payload)
	}
	if request.Name == ProtectedMCPRotateRequest || request.Name == ProtectedConfigMutateRequest {
		dispatch := dispatchDesktopMCPRotate
		if request.Name == ProtectedConfigMutateRequest {
			dispatch = dispatchDesktopConfigMutate
		}
		value, err := dispatch(ctx, server.operations, request.Payload)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromApplication(err), nil)
		}
		payload, err := marshalPayload(value)
		if err != nil {
			return responseEnvelope(binding, request.RequestID, protocolErrorFromDesktopProtocol(err), nil)
		}
		return responseEnvelope(binding, request.RequestID, nil, payload)
	}
	value, err := dispatchDesktopOperation(ctx, server.operations, request.Name, request.Payload)
	if err != nil {
		return responseEnvelope(binding, request.RequestID, protocolErrorFromApplication(err), nil)
	}
	payload, err := marshalPayload(value)
	if err != nil {
		return responseEnvelope(binding, request.RequestID, protocolErrorFromDesktopProtocol(err), nil)
	}
	return responseEnvelope(binding, request.RequestID, nil, payload)
}

func (server *Server) serveStream(conn io.ReadWriteCloser, binding desktopprotocol.SessionBinding, credential string) {
	ctx, cancel := context.WithCancel(server.ctx)
	writer := &lockedWriter{writer: conn}
	server.streamWG.Add(1)
	go func() {
		defer server.streamWG.Done()
		server.streamHeartbeatLoop(ctx, binding, writer)
	}()
	defer func() {
		cancel()
		server.subscriptions.closeSession(binding.SessionID)
	}()
	for {
		frame, err := readDesktopChannelFrame(conn, desktopChannelReadTimeout)
		if err != nil {
			return
		}
		if frame.Auth != "" || frame.Envelope.Channel != desktopprotocol.ChannelStream {
			return
		}
		if err := frame.Envelope.ValidateBinding(binding); err != nil {
			return
		}
		switch frame.Envelope.Kind {
		case desktopprotocol.KindHeartbeat:
			if server.registry.Heartbeat(binding, credential, desktopprotocol.ChannelStream) != nil {
				return
			}
			if writer.Write(wireFrame{Envelope: heartbeatEnvelope(binding, desktopprotocol.ChannelStream)}) != nil {
				return
			}
		case desktopprotocol.KindSubscribe:
			if server.startDesktopSubscription(ctx, binding, frame.Envelope, writer) != nil {
				return
			}
		case desktopprotocol.KindUnsubscribe:
			server.subscriptions.unsubscribe(binding.SessionID, frame.Envelope.SubscriptionID)
		default:
			return
		}
	}
}

func readDesktopChannelFrame(conn io.ReadWriteCloser, deadline time.Duration) (wireFrame, error) {
	if bounded, ok := conn.(interface{ SetReadDeadline(time.Time) error }); ok {
		_ = bounded.SetReadDeadline(time.Now().Add(deadline))
	}
	return readWireFrame(conn)
}

func waitDesktopRequests(requests *sync.WaitGroup, deadline time.Duration) bool {
	complete := make(chan struct{})
	go func() {
		requests.Wait()
		close(complete)
	}()
	timer := time.NewTimer(deadline)
	defer timer.Stop()
	select {
	case <-complete:
		return true
	case <-timer.C:
		return false
	}
}

func bindingFromEnvelope(envelope desktopprotocol.Envelope) desktopprotocol.SessionBinding {
	return desktopprotocol.SessionBinding{
		Version:   envelope.Version,
		RuntimeID: envelope.RuntimeID,
		RunID:     envelope.RunID,
		TargetID:  envelope.TargetID,
		SessionID: envelope.SessionID,
	}
}

func heartbeatEnvelope(binding desktopprotocol.SessionBinding, role desktopprotocol.ChannelRole) desktopprotocol.Envelope {
	return desktopprotocol.Envelope{
		Version:   binding.Version,
		Kind:      desktopprotocol.KindHeartbeat,
		Channel:   role,
		RuntimeID: binding.RuntimeID,
		RunID:     binding.RunID,
		TargetID:  binding.TargetID,
		SessionID: binding.SessionID,
	}
}

func responseEnvelope(binding desktopprotocol.SessionBinding, requestID desktopprotocol.RequestID, protocolErr *desktopprotocol.ProtocolError, payload json.RawMessage) desktopprotocol.Envelope {
	response := desktopprotocol.Envelope{
		Version:   binding.Version,
		Kind:      desktopprotocol.KindResponse,
		Channel:   desktopprotocol.ChannelControl,
		RuntimeID: binding.RuntimeID,
		RunID:     binding.RunID,
		TargetID:  binding.TargetID,
		SessionID: binding.SessionID,
		RequestID: requestID,
		Payload:   payload,
	}
	response.Error = protocolErr
	return response
}

func marshalPayload(value any) (json.RawMessage, error) {
	if value == nil {
		return nil, nil
	}
	data, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	if len(data) > desktopprotocol.MaxPayloadBytes {
		return nil, desktopProtocolError(desktopprotocol.ErrorTooLarge, "response payload exceeds desktop protocol limit")
	}
	return data, nil
}

type lockedWriter struct {
	mu     sync.Mutex
	writer io.Writer
}

func (writer *lockedWriter) Write(frame wireFrame) error {
	writer.mu.Lock()
	defer writer.mu.Unlock()
	if deadlineWriter, ok := writer.writer.(interface{ SetWriteDeadline(time.Time) error }); ok {
		_ = deadlineWriter.SetWriteDeadline(time.Now().Add(streamWriteTimeout))
		defer deadlineWriter.SetWriteDeadline(time.Time{})
	}
	return writeWireFrame(writer.writer, frame)
}

type netTransportListener struct {
	listener net.Listener
	endpoint Endpoint
	check    func(net.Conn) error
}

func (listener *netTransportListener) Accept() (io.ReadWriteCloser, error) {
	conn, err := listener.listener.Accept()
	if err != nil {
		return nil, err
	}
	if listener.check != nil {
		if err := listener.check(conn); err != nil {
			_ = conn.Close()
			return nil, err
		}
	}
	return conn, nil
}

func (listener *netTransportListener) Close() error       { return listener.listener.Close() }
func (listener *netTransportListener) Endpoint() Endpoint { return listener.endpoint }

func listenWSLLoopback() (transportListener, error) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	host, _, err := net.SplitHostPort(listener.Addr().String())
	if err != nil {
		_ = listener.Close()
		return nil, err
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	if ip == nil || !ip.IsLoopback() {
		_ = listener.Close()
		return nil, errors.New("WSL desktop transport refused non-loopback listener")
	}
	return &netTransportListener{
		listener: listener,
		endpoint: Endpoint{
			Kind:     EndpointWSLTCP,
			Address:  listener.Addr().String(),
			Ready:    true,
			Channels: []desktopprotocol.ChannelRole{desktopprotocol.ChannelControl, desktopprotocol.ChannelStream},
		},
	}, nil
}

func DialEndpoint(ctx context.Context, endpoint Endpoint) (io.ReadWriteCloser, error) {
	if err := endpoint.Validate(); err != nil {
		return nil, err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	switch endpoint.Kind {
	case EndpointUnixSocket, EndpointWSLTCP:
		network := "tcp"
		if endpoint.Kind == EndpointUnixSocket {
			network = "unix"
		}
		return (&net.Dialer{}).DialContext(ctx, network, endpoint.Address)
	case EndpointNamedPipe:
		return dialNamedPipe(ctx, endpoint.Address)
	default:
		return nil, fmt.Errorf("unsupported desktop endpoint kind %q", endpoint.Kind)
	}
}
