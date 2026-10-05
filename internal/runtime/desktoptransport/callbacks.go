package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"

	"go.mewis.me/codemcp/internal/idgen"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

const maxDesktopHostCallbacks = 64

type desktopCallbackEndpoint struct {
	info       desktopprotocol.SessionInfo
	binding    desktopprotocol.SessionBinding
	credential string
	writer     *lockedWriter
	ctx        context.Context
	cancel     context.CancelFunc
	semaphore  chan struct{}
	pending    map[desktopprotocol.RequestID]chan desktopprotocol.Envelope
}

type desktopCallbackBroker struct {
	mu       sync.Mutex
	registry *desktopprotocol.Registry
	hosts    map[desktopprotocol.SessionID]*desktopCallbackEndpoint
	onLost   func(desktopprotocol.SessionID, error)
	closed   bool
}

func newDesktopCallbackBroker(registry *desktopprotocol.Registry) *desktopCallbackBroker {
	return &desktopCallbackBroker{
		registry: registry,
		hosts:    map[desktopprotocol.SessionID]*desktopCallbackEndpoint{},
	}
}

func (broker *desktopCallbackBroker) setLostHandler(handler func(desktopprotocol.SessionID, error)) {
	if broker == nil {
		return
	}
	broker.mu.Lock()
	broker.onLost = handler
	broker.mu.Unlock()
}

func (broker *desktopCallbackBroker) attach(info desktopprotocol.SessionInfo, credential string, writer *lockedWriter, parent context.Context) error {
	if broker == nil || broker.registry == nil || writer == nil {
		return errors.New("desktop callback broker is unavailable")
	}
	if err := info.Binding.Validate(); err != nil {
		return err
	}
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithCancel(parent)
	endpoint := &desktopCallbackEndpoint{
		info:       info,
		binding:    info.Binding,
		credential: credential,
		writer:     writer,
		ctx:        ctx,
		cancel:     cancel,
		semaphore:  make(chan struct{}, maxDesktopHostCallbacks),
		pending:    map[desktopprotocol.RequestID]chan desktopprotocol.Envelope{},
	}
	broker.mu.Lock()
	defer broker.mu.Unlock()
	if broker.closed {
		cancel()
		return errors.New("desktop callback broker is closed")
	}
	if _, exists := broker.hosts[info.Binding.SessionID]; exists {
		cancel()
		return errors.New("desktop callback endpoint is already attached")
	}
	broker.hosts[info.Binding.SessionID] = endpoint
	return nil
}

func (broker *desktopCallbackBroker) notificationSession() (desktopprotocol.SessionInfo, bool) {
	if broker == nil {
		return desktopprotocol.SessionInfo{}, false
	}
	broker.mu.Lock()
	defer broker.mu.Unlock()
	if broker.closed {
		return desktopprotocol.SessionInfo{}, false
	}
	ids := make([]desktopprotocol.SessionID, 0, len(broker.hosts))
	for id, endpoint := range broker.hosts {
		if endpoint != nil && endpoint.info.Host.NativeNotifications {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return desktopprotocol.SessionInfo{}, false
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	endpoint := broker.hosts[ids[0]]
	if endpoint == nil {
		return desktopprotocol.SessionInfo{}, false
	}
	return endpoint.info, true
}

func (broker *desktopCallbackBroker) notificationSessionAttached(sessionID desktopprotocol.SessionID) bool {
	if broker == nil {
		return false
	}
	broker.mu.Lock()
	defer broker.mu.Unlock()
	if broker.closed {
		return false
	}
	endpoint := broker.hosts[sessionID]
	return endpoint != nil && endpoint.info.Host.NativeNotifications
}

func (broker *desktopCallbackBroker) call(ctx context.Context, sessionID desktopprotocol.SessionID, name string, payload json.RawMessage) (json.RawMessage, error) {
	if broker == nil || broker.registry == nil {
		return nil, errors.New("desktop callback broker is unavailable")
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, errors.New("desktop callback name is required")
	}
	if len(payload) > desktopprotocol.MaxPayloadBytes {
		return nil, desktopProtocolError(desktopprotocol.ErrorTooLarge, "desktop callback payload exceeds protocol limit")
	}
	if len(payload) > 0 && !json.Valid(payload) {
		return nil, desktopProtocolError(desktopprotocol.ErrorMalformed, "desktop callback payload must be valid JSON")
	}
	if ctx == nil {
		ctx = context.Background()
	}

	broker.mu.Lock()
	endpoint := broker.hosts[sessionID]
	if broker.closed || endpoint == nil {
		broker.mu.Unlock()
		return nil, errors.New("desktop host control channel is unavailable")
	}
	broker.mu.Unlock()

	select {
	case endpoint.semaphore <- struct{}{}:
		defer func() { <-endpoint.semaphore }()
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-endpoint.ctx.Done():
		return nil, errors.New("desktop host control channel was lost")
	}

	callCtx, cancel := context.WithCancel(endpoint.ctx)
	stopCaller := context.AfterFunc(ctx, cancel)
	defer func() {
		stopCaller()
		cancel()
	}()
	requestID := desktopprotocol.RequestID(idgen.Must("req", 8))
	requestCtx, finish, err := broker.registry.BeginRequest(callCtx, endpoint.binding, endpoint.credential, requestID)
	if err != nil {
		return nil, err
	}
	defer finish()

	responseCh := make(chan desktopprotocol.Envelope, 1)
	broker.mu.Lock()
	current := broker.hosts[sessionID]
	if broker.closed || current != endpoint {
		broker.mu.Unlock()
		return nil, errors.New("desktop host control channel changed before callback dispatch")
	}
	endpoint.pending[requestID] = responseCh
	broker.mu.Unlock()
	defer broker.removePending(sessionID, endpoint, requestID)

	request := desktopprotocol.Envelope{
		Version:   endpoint.binding.Version,
		Kind:      desktopprotocol.KindCallbackRequest,
		Channel:   desktopprotocol.ChannelControl,
		RuntimeID: endpoint.binding.RuntimeID,
		RunID:     endpoint.binding.RunID,
		TargetID:  endpoint.binding.TargetID,
		SessionID: endpoint.binding.SessionID,
		RequestID: requestID,
		Name:      name,
		Payload:   payload,
	}
	if err := request.ValidateBinding(endpoint.binding); err != nil {
		return nil, err
	}
	if err := endpoint.writer.Write(wireFrame{Envelope: request}); err != nil {
		broker.detach(sessionID, fmt.Errorf("desktop callback write failed: %w", err))
		return nil, err
	}

	select {
	case response := <-responseCh:
		if response.Error != nil {
			message := strings.TrimSpace(response.Error.Message)
			if message == "" {
				message = string(response.Error.Code)
			}
			return nil, fmt.Errorf("desktop callback %s failed: %s", name, message)
		}
		return append(json.RawMessage(nil), response.Payload...), nil
	case <-requestCtx.Done():
		select {
		case <-endpoint.ctx.Done():
		default:
			_ = endpoint.writer.Write(wireFrame{Envelope: desktopprotocol.Envelope{
				Version: endpoint.binding.Version, Kind: desktopprotocol.KindCancel, Channel: desktopprotocol.ChannelControl,
				RuntimeID: endpoint.binding.RuntimeID, RunID: endpoint.binding.RunID, TargetID: endpoint.binding.TargetID,
				SessionID: endpoint.binding.SessionID, RequestID: requestID,
			}})
		}
		if errors.Is(requestCtx.Err(), context.DeadlineExceeded) {
			return nil, fmt.Errorf("desktop callback %s timed out: %w", name, requestCtx.Err())
		}
		return nil, requestCtx.Err()
	}
}

func (broker *desktopCallbackBroker) resolve(sessionID desktopprotocol.SessionID, response desktopprotocol.Envelope) error {
	if broker == nil {
		return errors.New("desktop callback broker is unavailable")
	}
	if response.Kind != desktopprotocol.KindCallbackResponse {
		return errors.New("desktop callback response kind is invalid")
	}
	broker.mu.Lock()
	endpoint := broker.hosts[sessionID]
	if endpoint == nil {
		broker.mu.Unlock()
		return nil
	}
	if err := response.ValidateBinding(endpoint.binding); err != nil {
		broker.mu.Unlock()
		return err
	}
	responseCh := endpoint.pending[response.RequestID]
	if responseCh != nil {
		delete(endpoint.pending, response.RequestID)
	}
	broker.mu.Unlock()
	if responseCh != nil {
		responseCh <- response
	}
	return nil
}

func (broker *desktopCallbackBroker) removePending(sessionID desktopprotocol.SessionID, endpoint *desktopCallbackEndpoint, requestID desktopprotocol.RequestID) {
	if broker == nil || endpoint == nil {
		return
	}
	broker.mu.Lock()
	if broker.hosts[sessionID] == endpoint {
		delete(endpoint.pending, requestID)
	}
	broker.mu.Unlock()
}

func (broker *desktopCallbackBroker) detach(sessionID desktopprotocol.SessionID, reason error) {
	if broker == nil {
		return
	}
	broker.mu.Lock()
	endpoint := broker.hosts[sessionID]
	if endpoint != nil {
		delete(broker.hosts, sessionID)
	}
	handler := broker.onLost
	broker.mu.Unlock()
	if endpoint == nil {
		return
	}
	endpoint.cancel()
	if handler != nil {
		if reason == nil {
			reason = errors.New("desktop host control channel disconnected")
		}
		handler(sessionID, reason)
	}
}

func (broker *desktopCallbackBroker) close() {
	if broker == nil {
		return
	}
	broker.mu.Lock()
	if broker.closed {
		broker.mu.Unlock()
		return
	}
	broker.closed = true
	ids := make([]desktopprotocol.SessionID, 0, len(broker.hosts))
	for id := range broker.hosts {
		ids = append(ids, id)
	}
	broker.mu.Unlock()
	for _, id := range ids {
		broker.detach(id, errors.New("desktop callback broker closed"))
	}
}
