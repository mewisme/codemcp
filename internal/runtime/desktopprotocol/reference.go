package desktopprotocol

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/idgen"
)

type ReferenceCallbackHandler func(context.Context, string, json.RawMessage) (json.RawMessage, error)

type ReferenceRequestHandler func(context.Context, Envelope, *ReferenceClient) (Envelope, error)

type ReferenceClient struct {
	mu              sync.Mutex
	registry        *Registry
	binding         SessionBinding
	credential      string
	control         *ChannelLease
	stream          *ChannelLease
	callbackHandler ReferenceCallbackHandler
	closed          bool
}

func ConnectReferenceClient(ctx context.Context, registry *Registry, hello Hello, callbackHandler ReferenceCallbackHandler) (*ReferenceClient, error) {
	if registry == nil {
		return nil, validationError(ErrorUnavailable, "registry", "desktop session registry is unavailable")
	}
	helloPayload, err := json.Marshal(hello)
	if err != nil {
		return nil, err
	}
	helloEnvelope, err := referenceFrame(Envelope{
		Version:  Version,
		Kind:     KindHello,
		Channel:  ChannelControl,
		TargetID: hello.TargetID,
		Payload:  helloPayload,
	})
	if err != nil {
		return nil, err
	}
	var negotiated Hello
	if err := json.Unmarshal(helloEnvelope.Payload, &negotiated); err != nil {
		return nil, validationError(ErrorMalformed, "hello", "reference hello payload cannot be decoded")
	}
	var bootstrap string
	if err := registry.IssueBootstrap(func(secret string, _ time.Time) error {
		bootstrap = secret
		return nil
	}); err != nil {
		return nil, err
	}
	var (
		binding    SessionBinding
		credential string
	)
	if _, err := registry.Handshake(ctx, bootstrap, negotiated, func(value SessionBinding, secret string) error {
		binding = value
		credential = secret
		return nil
	}); err != nil {
		return nil, err
	}
	handshakeEnvelope, err := referenceFrame(Envelope{
		Version:   binding.Version,
		Kind:      KindHandshake,
		Channel:   ChannelControl,
		RuntimeID: binding.RuntimeID,
		RunID:     binding.RunID,
		TargetID:  binding.TargetID,
		SessionID: binding.SessionID,
	})
	if err != nil {
		return nil, err
	}
	if handshakeEnvelope.RuntimeID != binding.RuntimeID ||
		handshakeEnvelope.RunID != binding.RunID ||
		handshakeEnvelope.TargetID != binding.TargetID ||
		handshakeEnvelope.SessionID != binding.SessionID {
		return nil, validationError(ErrorStaleSession, "handshake", "reference handshake binding drifted")
	}
	control, err := registry.AttachChannel(binding, credential, ChannelControl)
	if err != nil {
		_ = registry.CloseSession(binding, credential)
		return nil, err
	}
	stream, err := registry.AttachChannel(binding, credential, ChannelStream)
	if err != nil {
		control.Close()
		_ = registry.CloseSession(binding, credential)
		return nil, err
	}
	return &ReferenceClient{
		registry:        registry,
		binding:         binding,
		credential:      credential,
		control:         control,
		stream:          stream,
		callbackHandler: callbackHandler,
	}, nil
}

func (client *ReferenceClient) Binding() SessionBinding {
	if client == nil {
		return SessionBinding{}
	}
	client.mu.Lock()
	defer client.mu.Unlock()
	return client.binding
}

// DisconnectChannel simulates a launcher-side channel loss without closing the
// authenticated reference session. It exists for protocol acceptance and
// reconnect testing; production launchers use the transport directly.
func (client *ReferenceClient) DisconnectChannel(role ChannelRole) error {
	if client == nil {
		return validationError(ErrorUnavailable, "session_id", "reference desktop client is unavailable")
	}
	client.mu.Lock()
	if client.closed {
		client.mu.Unlock()
		return validationError(ErrorUnavailable, "session_id", "reference desktop client is closed")
	}
	var lease *ChannelLease
	switch role {
	case ChannelControl:
		lease, client.control = client.control, nil
	case ChannelStream:
		lease, client.stream = client.stream, nil
	default:
		client.mu.Unlock()
		return validationError(ErrorInvalidRequest, "channel", "reference desktop channel is invalid")
	}
	client.mu.Unlock()
	if lease != nil {
		lease.Close()
	}
	return nil
}

// ReconnectChannel reattaches one reference channel to the existing session.
// It fails closed when the runtime binding or session credential is stale.
func (client *ReferenceClient) ReconnectChannel(role ChannelRole) error {
	if client == nil {
		return validationError(ErrorUnavailable, "session_id", "reference desktop client is unavailable")
	}
	client.mu.Lock()
	if client.closed {
		client.mu.Unlock()
		return validationError(ErrorUnavailable, "session_id", "reference desktop client is closed")
	}
	switch role {
	case ChannelControl:
		if client.control != nil {
			client.mu.Unlock()
			return validationError(ErrorConflict, "channel", "reference control channel is already attached")
		}
	case ChannelStream:
		if client.stream != nil {
			client.mu.Unlock()
			return validationError(ErrorConflict, "channel", "reference stream channel is already attached")
		}
	default:
		client.mu.Unlock()
		return validationError(ErrorInvalidRequest, "channel", "reference desktop channel is invalid")
	}
	registry, binding, credential := client.registry, client.binding, client.credential
	client.mu.Unlock()

	lease, err := registry.AttachChannel(binding, credential, role)
	if err != nil {
		return err
	}
	client.mu.Lock()
	defer client.mu.Unlock()
	if client.closed {
		lease.Close()
		return validationError(ErrorUnavailable, "session_id", "reference desktop client is closed")
	}
	switch role {
	case ChannelControl:
		if client.control != nil {
			lease.Close()
			return validationError(ErrorConflict, "channel", "reference control channel was concurrently attached")
		}
		client.control = lease
	case ChannelStream:
		if client.stream != nil {
			lease.Close()
			return validationError(ErrorConflict, "channel", "reference stream channel was concurrently attached")
		}
		client.stream = lease
	}
	return nil
}

func (client *ReferenceClient) Exchange(ctx context.Context, name string, payload json.RawMessage, handler ReferenceRequestHandler) (Envelope, error) {
	if client == nil || handler == nil {
		return Envelope{}, validationError(ErrorInvalidRequest, "request", "reference request handler is required")
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return Envelope{}, validationError(ErrorInvalidRequest, "name", "request name is required")
	}
	client.mu.Lock()
	if client.closed {
		client.mu.Unlock()
		return Envelope{}, validationError(ErrorUnavailable, "session_id", "reference desktop client is closed")
	}
	binding := client.binding
	credential := client.credential
	registry := client.registry
	client.mu.Unlock()

	requestID := RequestID(idgen.Must("req", 8))
	requestCtx, finish, err := registry.BeginRequest(ctx, binding, credential, requestID)
	if err != nil {
		return Envelope{}, err
	}
	defer finish()
	request := Envelope{
		Version:   binding.Version,
		Kind:      KindRequest,
		Channel:   ChannelControl,
		RuntimeID: binding.RuntimeID,
		RunID:     binding.RunID,
		TargetID:  binding.TargetID,
		SessionID: binding.SessionID,
		RequestID: requestID,
		Name:      name,
		Payload:   payload,
	}
	request, err = referenceFrame(request)
	if err != nil {
		return Envelope{}, err
	}
	if err := request.ValidateBinding(binding); err != nil {
		return Envelope{}, err
	}
	response, err := handler(requestCtx, request, client)
	if err != nil {
		return Envelope{}, err
	}
	response, err = referenceFrame(response)
	if err != nil {
		return Envelope{}, err
	}
	if err := response.ValidateBinding(binding); err != nil {
		return Envelope{}, err
	}
	if response.Kind != KindResponse || response.RequestID != requestID {
		return Envelope{}, validationError(ErrorInvalidRequest, "request_id", "reference response does not match the request")
	}
	return response, nil
}

func (client *ReferenceClient) Callback(ctx context.Context, name string, payload json.RawMessage) (Envelope, error) {
	if client == nil {
		return Envelope{}, validationError(ErrorUnavailable, "session_id", "reference desktop client is unavailable")
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return Envelope{}, validationError(ErrorInvalidRequest, "name", "callback name is required")
	}
	client.mu.Lock()
	if client.closed {
		client.mu.Unlock()
		return Envelope{}, validationError(ErrorUnavailable, "session_id", "reference desktop client is closed")
	}
	binding := client.binding
	credential := client.credential
	registry := client.registry
	handler := client.callbackHandler
	client.mu.Unlock()
	if handler == nil {
		return Envelope{}, validationError(ErrorUnavailable, "callback", "reference callback handler is unavailable")
	}

	requestID := RequestID(idgen.Must("req", 8))
	callbackCtx, finish, err := registry.BeginRequest(ctx, binding, credential, requestID)
	if err != nil {
		return Envelope{}, err
	}
	defer finish()
	request := Envelope{
		Version:   binding.Version,
		Kind:      KindCallbackRequest,
		Channel:   ChannelControl,
		RuntimeID: binding.RuntimeID,
		RunID:     binding.RunID,
		TargetID:  binding.TargetID,
		SessionID: binding.SessionID,
		RequestID: requestID,
		Name:      name,
		Payload:   payload,
	}
	request, err = referenceFrame(request)
	if err != nil {
		return Envelope{}, err
	}
	if err := request.ValidateBinding(binding); err != nil {
		return Envelope{}, err
	}

	result, callbackErr := handler(callbackCtx, request.Name, request.Payload)
	response := Envelope{
		Version:   binding.Version,
		Kind:      KindCallbackResponse,
		Channel:   ChannelControl,
		RuntimeID: binding.RuntimeID,
		RunID:     binding.RunID,
		TargetID:  binding.TargetID,
		SessionID: binding.SessionID,
		RequestID: requestID,
		Payload:   result,
	}
	if callbackErr != nil {
		response.Payload = nil
		response.Error = &ProtocolError{Code: ErrorInternal, Message: "desktop callback failed"}
	}
	response, err = referenceFrame(response)
	if err != nil {
		return Envelope{}, err
	}
	if err := response.ValidateBinding(binding); err != nil {
		return Envelope{}, err
	}
	return response, nil
}

func referenceFrame(envelope Envelope) (Envelope, error) {
	data, err := EncodeFrame(envelope)
	if err != nil {
		return Envelope{}, err
	}
	return DecodeFrame(data)
}

func (client *ReferenceClient) Heartbeat() error {
	if client == nil {
		return validationError(ErrorUnavailable, "session_id", "reference desktop client is unavailable")
	}
	client.mu.Lock()
	if client.closed {
		client.mu.Unlock()
		return validationError(ErrorUnavailable, "session_id", "reference desktop client is closed")
	}
	binding := client.binding
	credential := client.credential
	registry := client.registry
	client.mu.Unlock()
	if err := registry.Heartbeat(binding, credential, ChannelControl); err != nil {
		return err
	}
	return registry.Heartbeat(binding, credential, ChannelStream)
}

func (client *ReferenceClient) Close() error {
	if client == nil {
		return nil
	}
	client.mu.Lock()
	if client.closed {
		client.mu.Unlock()
		return nil
	}
	client.closed = true
	control := client.control
	stream := client.stream
	registry := client.registry
	binding := client.binding
	credential := client.credential
	client.credential = ""
	client.mu.Unlock()
	if stream != nil {
		stream.Close()
	}
	if control != nil {
		control.Close()
	}
	if registry == nil {
		return nil
	}
	err := registry.CloseSession(binding, credential)
	if IsErrorCode(err, ErrorUnauthenticated) || IsErrorCode(err, ErrorStaleSession) {
		return nil
	}
	return err
}

func ReferenceResponse(request Envelope, payload json.RawMessage, protocolErr *ProtocolError) (Envelope, error) {
	if request.Kind != KindRequest {
		return Envelope{}, errors.New("reference response requires a request envelope")
	}
	response := Envelope{
		Version:   request.Version,
		Kind:      KindResponse,
		Channel:   ChannelControl,
		RuntimeID: request.RuntimeID,
		RunID:     request.RunID,
		TargetID:  request.TargetID,
		SessionID: request.SessionID,
		RequestID: request.RequestID,
		Payload:   payload,
		Error:     protocolErr,
	}
	if err := response.Validate(); err != nil {
		return Envelope{}, err
	}
	return response, nil
}
