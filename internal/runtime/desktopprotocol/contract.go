package desktopprotocol

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	Version = 1

	MaxFrameBytes        = 64 * 1024
	MaxPayloadBytes      = 48 * 1024
	MaxNameBytes         = 256
	MaxErrorMessageBytes = 1024
	MaxCredentialBytes   = 256
	MaxEngineBytes       = 64
	MaxSurfaces          = 128

	DefaultBootstrapTicketTTL = 30 * time.Second
	DefaultHandshakeTimeout   = 10 * time.Second

	BootstrapTicketSingleUse = true
)

type MessageKind string

const (
	KindHello            MessageKind = "hello"
	KindHandshake        MessageKind = "handshake"
	KindRequest          MessageKind = "request"
	KindResponse         MessageKind = "response"
	KindCallbackRequest  MessageKind = "callback_request"
	KindCallbackResponse MessageKind = "callback_response"
	KindSubscribe        MessageKind = "subscribe"
	KindUnsubscribe      MessageKind = "unsubscribe"
	KindEventBatch       MessageKind = "event_batch"
	KindGap              MessageKind = "gap"
	KindHeartbeat        MessageKind = "heartbeat"
	KindCancel           MessageKind = "cancel"
	KindClose            MessageKind = "close"
)

func (kind MessageKind) Valid() bool {
	switch kind {
	case KindHello, KindHandshake, KindRequest, KindResponse,
		KindCallbackRequest, KindCallbackResponse, KindSubscribe,
		KindUnsubscribe, KindEventBatch, KindGap, KindHeartbeat,
		KindCancel, KindClose:
		return true
	default:
		return false
	}
}

type ChannelRole string

const (
	ChannelControl ChannelRole = "control"
	ChannelStream  ChannelRole = "stream"
)

func (role ChannelRole) Valid() bool {
	return role == ChannelControl || role == ChannelStream
}

type RuntimeID string
type RunID string
type SessionID string
type TargetID string
type SurfaceID string
type ProfileID string
type RequestID string
type SubscriptionID string

func (id RuntimeID) Validate() error { return validateHexID("runtime_id", string(id), "inst", 16) }
func (id RunID) Validate() error     { return validateHexID("run_id", string(id), "run", 8) }
func (id SessionID) Validate() error { return validateHexID("session_id", string(id), "dsk", 8) }
func (id TargetID) Validate() error  { return validateHexID("target_id", string(id), "target", 8) }
func (id SurfaceID) Validate() error { return validateHexID("surface_id", string(id), "surface", 8) }
func (id ProfileID) Validate() error { return validateHexID("profile_id", string(id), "profile", 8) }
func (id RequestID) Validate() error { return validateHexID("request_id", string(id), "req", 8) }
func (id SubscriptionID) Validate() error {
	return validateHexID("subscription_id", string(id), "sub", 8)
}

func validateHexID(field, value, prefix string, bytes int) error {
	value = strings.TrimSpace(value)
	expectedPrefix := prefix + "_"
	if !strings.HasPrefix(value, expectedPrefix) || len(value) != len(expectedPrefix)+bytes*2 {
		return fmt.Errorf("%s must use %s<%d lowercase hex characters>", field, expectedPrefix, bytes*2)
	}
	hexValue := strings.TrimPrefix(value, expectedPrefix)
	if hexValue != strings.ToLower(hexValue) {
		return fmt.Errorf("%s must use lowercase hex", field)
	}
	if _, err := hex.DecodeString(hexValue); err != nil {
		return fmt.Errorf("%s must use lowercase hex", field)
	}
	return nil
}

type ErrorCode string

const (
	ErrorMalformed          ErrorCode = "malformed"
	ErrorTooLarge           ErrorCode = "too_large"
	ErrorUnsupportedVersion ErrorCode = "unsupported_version"
	ErrorUnauthenticated    ErrorCode = "unauthenticated"
	ErrorStaleSession       ErrorCode = "stale_session"
	ErrorInvalidRequest     ErrorCode = "invalid_request"
	ErrorInvalidArgument    ErrorCode = "invalid_argument"
	ErrorNotFound           ErrorCode = "not_found"
	ErrorConflict           ErrorCode = "conflict"
	ErrorUnavailable        ErrorCode = "unavailable"
	ErrorUnsupported        ErrorCode = "unsupported"
	ErrorTimeout            ErrorCode = "timeout"
	ErrorCancelled          ErrorCode = "cancelled"
	ErrorInternal           ErrorCode = "internal"
)

func (code ErrorCode) Valid() bool {
	switch code {
	case ErrorMalformed, ErrorTooLarge, ErrorUnsupportedVersion,
		ErrorUnauthenticated, ErrorStaleSession, ErrorInvalidRequest,
		ErrorInvalidArgument, ErrorNotFound, ErrorConflict, ErrorUnavailable, ErrorUnsupported, ErrorTimeout, ErrorCancelled,
		ErrorInternal:
		return true
	default:
		return false
	}
}

type ProtocolError struct {
	Code      ErrorCode `json:"code"`
	Message   string    `json:"message,omitempty"`
	Retryable bool      `json:"retryable,omitempty"`
	Stale     bool      `json:"stale,omitempty"`
}

func (value ProtocolError) Validate() error {
	if !value.Code.Valid() {
		return validationError(ErrorInvalidRequest, "error.code", "unsupported protocol error code")
	}
	if !utf8.ValidString(value.Message) || len(value.Message) > MaxErrorMessageBytes {
		return validationError(ErrorInvalidRequest, "error.message", fmt.Sprintf("message exceeds %d-byte limit or is invalid UTF-8", MaxErrorMessageBytes))
	}
	return nil
}

type Envelope struct {
	Version        int             `json:"version"`
	Kind           MessageKind     `json:"kind"`
	Channel        ChannelRole     `json:"channel"`
	RuntimeID      RuntimeID       `json:"runtime_id,omitempty"`
	RunID          RunID           `json:"run_id,omitempty"`
	TargetID       TargetID        `json:"target_id,omitempty"`
	SessionID      SessionID       `json:"session_id,omitempty"`
	RequestID      RequestID       `json:"request_id,omitempty"`
	SubscriptionID SubscriptionID  `json:"subscription_id,omitempty"`
	Name           string          `json:"name,omitempty"`
	Payload        json.RawMessage `json:"payload,omitempty"`
	Error          *ProtocolError  `json:"error,omitempty"`
}

func (envelope Envelope) Validate() error {
	if envelope.Version != Version {
		return validationError(ErrorUnsupportedVersion, "version", fmt.Sprintf("unsupported desktop protocol version %d", envelope.Version))
	}
	if !envelope.Kind.Valid() {
		return validationError(ErrorMalformed, "kind", "unknown desktop protocol message kind")
	}
	if !envelope.Channel.Valid() {
		return validationError(ErrorMalformed, "channel", "unknown desktop protocol channel")
	}
	if !kindAllowsChannel(envelope.Kind, envelope.Channel) {
		return validationError(ErrorInvalidRequest, "channel", fmt.Sprintf("%s messages cannot use %s channel", envelope.Kind, envelope.Channel))
	}
	if err := validateOptionalID("runtime_id", string(envelope.RuntimeID), envelope.RuntimeID.Validate); err != nil {
		return err
	}
	if err := validateOptionalID("run_id", string(envelope.RunID), envelope.RunID.Validate); err != nil {
		return err
	}
	if err := validateOptionalID("target_id", string(envelope.TargetID), envelope.TargetID.Validate); err != nil {
		return err
	}
	if err := validateOptionalID("session_id", string(envelope.SessionID), envelope.SessionID.Validate); err != nil {
		return err
	}
	if err := validateOptionalID("request_id", string(envelope.RequestID), envelope.RequestID.Validate); err != nil {
		return err
	}
	if err := validateOptionalID("subscription_id", string(envelope.SubscriptionID), envelope.SubscriptionID.Validate); err != nil {
		return err
	}
	if !utf8.ValidString(envelope.Name) || len(envelope.Name) > MaxNameBytes {
		return validationError(ErrorInvalidRequest, "name", fmt.Sprintf("name exceeds %d-byte limit or is invalid UTF-8", MaxNameBytes))
	}
	if len(envelope.Payload) > MaxPayloadBytes {
		return validationError(ErrorTooLarge, "payload", fmt.Sprintf("payload exceeds %d-byte limit", MaxPayloadBytes))
	}
	if len(envelope.Payload) > 0 && !json.Valid(envelope.Payload) {
		return validationError(ErrorMalformed, "payload", "payload must be valid JSON")
	}
	if envelope.Error != nil {
		if err := envelope.Error.Validate(); err != nil {
			return err
		}
	}
	if requiresAuthenticatedBinding(envelope.Kind) {
		if envelope.RuntimeID == "" || envelope.RunID == "" || envelope.TargetID == "" || envelope.SessionID == "" {
			return validationError(ErrorUnauthenticated, "session_id", "authenticated desktop message is missing runtime/session binding")
		}
	}
	switch envelope.Kind {
	case KindRequest, KindCallbackRequest:
		if envelope.RequestID == "" || strings.TrimSpace(envelope.Name) == "" {
			return validationError(ErrorInvalidRequest, "request_id", "request messages require request_id and name")
		}
	case KindResponse, KindCallbackResponse, KindCancel:
		if envelope.RequestID == "" {
			return validationError(ErrorInvalidRequest, "request_id", "response/cancel messages require request_id")
		}
	case KindSubscribe:
		if envelope.SubscriptionID == "" || strings.TrimSpace(envelope.Name) == "" {
			return validationError(ErrorInvalidRequest, "subscription_id", "subscribe messages require subscription_id and name")
		}
	case KindUnsubscribe, KindEventBatch, KindGap:
		if envelope.SubscriptionID == "" {
			return validationError(ErrorInvalidRequest, "subscription_id", "stream messages require subscription_id")
		}
	}
	return nil
}

func kindAllowsChannel(kind MessageKind, channel ChannelRole) bool {
	switch kind {
	case KindHello, KindHandshake, KindRequest, KindResponse, KindCallbackRequest, KindCallbackResponse, KindCancel, KindClose:
		return channel == ChannelControl
	case KindSubscribe, KindUnsubscribe, KindEventBatch, KindGap:
		return channel == ChannelStream
	case KindHeartbeat:
		return channel == ChannelControl || channel == ChannelStream
	default:
		return false
	}
}

func requiresAuthenticatedBinding(kind MessageKind) bool {
	return kind != KindHello && kind != KindHandshake
}

func validateOptionalID(field, raw string, validate func() error) error {
	if raw == "" {
		return nil
	}
	if err := validate(); err != nil {
		return validationError(ErrorInvalidRequest, field, err.Error())
	}
	return nil
}

type SessionBinding struct {
	Version   int       `json:"version"`
	RuntimeID RuntimeID `json:"runtime_id"`
	RunID     RunID     `json:"run_id"`
	TargetID  TargetID  `json:"target_id"`
	SessionID SessionID `json:"session_id"`
}

func (binding SessionBinding) Validate() error {
	if binding.Version != Version {
		return validationError(ErrorUnsupportedVersion, "version", fmt.Sprintf("unsupported desktop protocol version %d", binding.Version))
	}
	checks := []struct {
		field    string
		validate func() error
	}{
		{"runtime_id", binding.RuntimeID.Validate},
		{"run_id", binding.RunID.Validate},
		{"target_id", binding.TargetID.Validate},
		{"session_id", binding.SessionID.Validate},
	}
	for _, check := range checks {
		if err := check.validate(); err != nil {
			return validationError(ErrorInvalidRequest, check.field, err.Error())
		}
	}
	return nil
}

func (envelope Envelope) ValidateBinding(binding SessionBinding) error {
	if err := envelope.Validate(); err != nil {
		return err
	}
	if !requiresAuthenticatedBinding(envelope.Kind) {
		return nil
	}
	if err := binding.Validate(); err != nil {
		return err
	}
	if envelope.Version != binding.Version ||
		envelope.RuntimeID != binding.RuntimeID ||
		envelope.RunID != binding.RunID ||
		envelope.TargetID != binding.TargetID ||
		envelope.SessionID != binding.SessionID {
		return validationError(ErrorStaleSession, "session_id", "desktop session binding no longer matches the active runtime")
	}
	return nil
}

type SurfaceCapabilities struct {
	Navigate   bool `json:"navigate"`
	Evaluate   bool `json:"evaluate"`
	Close      bool `json:"close"`
	Focus      bool `json:"focus,omitempty"`
	Keyboard   bool `json:"keyboard,omitempty"`
	Visibility bool `json:"visibility,omitempty"`
	Liveness   bool `json:"liveness,omitempty"`
}

func (value SurfaceCapabilities) SupportsManagedChatGPT() bool {
	return value.Navigate && value.Evaluate && value.Close
}

type HostCapabilities struct {
	Engine              string              `json:"engine"`
	ProfileID           ProfileID           `json:"profile_id"`
	ProfileReady        bool                `json:"profile_ready"`
	NativeNotifications bool                `json:"native_notifications,omitempty"`
	MaxSurfaces         int                 `json:"max_surfaces"`
	Surface             SurfaceCapabilities `json:"surface"`
}

func (value HostCapabilities) Validate() error {
	value.Engine = strings.TrimSpace(value.Engine)
	if value.Engine == "" || !utf8.ValidString(value.Engine) || len(value.Engine) > MaxEngineBytes {
		return validationError(ErrorInvalidRequest, "engine", fmt.Sprintf("engine must be non-empty valid UTF-8 within %d bytes", MaxEngineBytes))
	}
	if err := value.ProfileID.Validate(); err != nil {
		return validationError(ErrorInvalidRequest, "profile_id", err.Error())
	}
	if value.MaxSurfaces < 1 || value.MaxSurfaces > MaxSurfaces {
		return validationError(ErrorInvalidRequest, "max_surfaces", fmt.Sprintf("max_surfaces must be between 1 and %d", MaxSurfaces))
	}
	return nil
}

type BootstrapTicket struct {
	value     string
	expiresAt time.Time
}

func NewBootstrapTicket(value string, expiresAt time.Time) (BootstrapTicket, error) {
	value = strings.TrimSpace(value)
	if value == "" || len(value) > MaxCredentialBytes || !utf8.ValidString(value) {
		return BootstrapTicket{}, errors.New("desktop bootstrap ticket is invalid")
	}
	if expiresAt.IsZero() {
		return BootstrapTicket{}, errors.New("desktop bootstrap ticket expiry is required")
	}
	return BootstrapTicket{value: value, expiresAt: expiresAt.UTC()}, nil
}

func (ticket BootstrapTicket) ExpiresAt() time.Time { return ticket.expiresAt }
func (ticket BootstrapTicket) ValidAt(now time.Time) bool {
	return ticket.value != "" && !ticket.expiresAt.IsZero() && now.UTC().Before(ticket.expiresAt)
}
func (BootstrapTicket) String() string               { return "<desktop-bootstrap-ticket>" }
func (BootstrapTicket) GoString() string             { return "desktopprotocol.BootstrapTicket{<redacted>}" }
func (BootstrapTicket) MarshalJSON() ([]byte, error) { return []byte("null"), nil }

type SessionCredential struct {
	value string
}

func NewSessionCredential(value string) (SessionCredential, error) {
	value = strings.TrimSpace(value)
	if value == "" || len(value) > MaxCredentialBytes || !utf8.ValidString(value) {
		return SessionCredential{}, errors.New("desktop session credential is invalid")
	}
	return SessionCredential{value: value}, nil
}

func (SessionCredential) String() string               { return "<desktop-session-credential>" }
func (SessionCredential) GoString() string             { return "desktopprotocol.SessionCredential{<redacted>}" }
func (SessionCredential) MarshalJSON() ([]byte, error) { return []byte("null"), nil }

type ValidationError struct {
	Code   ErrorCode `json:"code"`
	Field  string    `json:"field,omitempty"`
	Detail string    `json:"-"`
}

func (value *ValidationError) Error() string {
	if value == nil {
		return "desktop protocol validation failed"
	}
	message := "desktop protocol validation failed"
	if value.Code != "" {
		message += ": " + string(value.Code)
	}
	if value.Field != "" {
		message += ": " + value.Field
	}
	if value.Detail != "" {
		message += ": " + value.Detail
	}
	return message
}

func AsValidationError(err error) (*ValidationError, bool) {
	var value *ValidationError
	if !errors.As(err, &value) || value == nil {
		return nil, false
	}
	return value, true
}

func IsErrorCode(err error, code ErrorCode) bool {
	value, ok := AsValidationError(err)
	return ok && value.Code == code
}

func validationError(code ErrorCode, field, detail string) *ValidationError {
	return &ValidationError{Code: code, Field: field, Detail: detail}
}

func DecodeFrame(data []byte) (Envelope, error) {
	if len(data) > MaxFrameBytes {
		return Envelope{}, validationError(ErrorTooLarge, "frame", fmt.Sprintf("frame exceeds %d-byte limit", MaxFrameBytes))
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var envelope Envelope
	if err := decoder.Decode(&envelope); err != nil {
		return Envelope{}, validationError(ErrorMalformed, "frame", "frame must be one valid desktop protocol JSON object")
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return Envelope{}, validationError(ErrorMalformed, "frame", "frame must contain exactly one JSON object")
	}
	if err := envelope.Validate(); err != nil {
		return Envelope{}, err
	}
	return envelope, nil
}

func EncodeFrame(envelope Envelope) ([]byte, error) {
	if err := envelope.Validate(); err != nil {
		return nil, err
	}
	data, err := json.Marshal(envelope)
	if err != nil {
		return nil, validationError(ErrorMalformed, "frame", "frame cannot be encoded")
	}
	if len(data) > MaxFrameBytes {
		return nil, validationError(ErrorTooLarge, "frame", fmt.Sprintf("frame exceeds %d-byte limit", MaxFrameBytes))
	}
	return data, nil
}
