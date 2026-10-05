package desktopprotocol

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
)

var testBinding = SessionBinding{
	Version:   Version,
	RuntimeID: RuntimeID("inst_0123456789abcdef0123456789abcdef"),
	RunID:     RunID("run_0123456789abcdef"),
	TargetID:  TargetID("target_0123456789abcdef"),
	SessionID: SessionID("dsk_0123456789abcdef"),
}

func TestEnvelopeRejectsUnsupportedVersionAndUnknownKind(t *testing.T) {
	envelope := validRequestEnvelope()
	envelope.Version++
	if err := envelope.Validate(); !IsErrorCode(err, ErrorUnsupportedVersion) {
		t.Fatalf("unsupported version error=%v", err)
	}
	envelope = validRequestEnvelope()
	envelope.Kind = MessageKind("future")
	if err := envelope.Validate(); !IsErrorCode(err, ErrorMalformed) {
		t.Fatalf("unknown kind error=%v", err)
	}
}

func TestDecodeFrameRejectsUnknownFieldsAndOversizedFrame(t *testing.T) {
	raw := fmt.Sprintf(
		"{\"version\":%d,\"kind\":\"hello\",\"channel\":\"control\",\"future\":true}",
		Version,
	)
	if _, err := DecodeFrame([]byte(raw)); !IsErrorCode(err, ErrorMalformed) {
		t.Fatalf("unknown field error=%v", err)
	}
	if _, err := DecodeFrame(make([]byte, MaxFrameBytes+1)); !IsErrorCode(err, ErrorTooLarge) {
		t.Fatalf("oversized frame error=%v", err)
	}
}

func TestEnvelopeRejectsOversizedOrMalformedPayload(t *testing.T) {
	envelope := validRequestEnvelope()
	envelope.Payload = json.RawMessage("\"" + strings.Repeat("x", MaxPayloadBytes) + "\"")
	if err := envelope.Validate(); !IsErrorCode(err, ErrorTooLarge) {
		t.Fatalf("oversized payload error=%v", err)
	}
	envelope = validRequestEnvelope()
	envelope.Payload = json.RawMessage("{\"broken\"")
	if err := envelope.Validate(); !IsErrorCode(err, ErrorMalformed) {
		t.Fatalf("malformed payload error=%v", err)
	}
}

func TestEnvelopeRequiresAuthenticatedBindingAndKindSpecificIDs(t *testing.T) {
	envelope := validRequestEnvelope()
	envelope.SessionID = ""
	if err := envelope.Validate(); !IsErrorCode(err, ErrorUnauthenticated) {
		t.Fatalf("missing session binding error=%v", err)
	}

	envelope = validRequestEnvelope()
	envelope.RequestID = ""
	if err := envelope.Validate(); !IsErrorCode(err, ErrorInvalidRequest) {
		t.Fatalf("missing request id error=%v", err)
	}

	envelope = validRequestEnvelope()
	envelope.Channel = ChannelStream
	if err := envelope.Validate(); !IsErrorCode(err, ErrorInvalidRequest) {
		t.Fatalf("wrong channel error=%v", err)
	}

	subscribe := boundEnvelope(KindSubscribe, ChannelStream)
	subscribe.SubscriptionID = SubscriptionID("sub_0123456789abcdef")
	if err := subscribe.Validate(); !IsErrorCode(err, ErrorInvalidRequest) {
		t.Fatalf("subscribe without name error=%v", err)
	}
}

func TestIdentityValidationRejectsMalformedValues(t *testing.T) {
	tests := []struct {
		name     string
		validate func() error
	}{
		{"runtime prefix", RuntimeID("runtime_0123456789abcdef0123456789abcdef").Validate},
		{"runtime length", RuntimeID("inst_0123").Validate},
		{"run uppercase", RunID("run_0123456789abcdeF").Validate},
		{"session non hex", SessionID("dsk_0123456789abcdeg").Validate},
		{"target prefix", TargetID("host_0123456789abcdef").Validate},
		{"surface length", SurfaceID("surface_01234567").Validate},
		{"profile non hex", ProfileID("profile_zzzzzzzzzzzzzzzz").Validate},
		{"request prefix", RequestID("call_0123456789abcdef").Validate},
		{"subscription length", SubscriptionID("sub_0123").Validate},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if err := test.validate(); err == nil {
				t.Fatal("malformed identity unexpectedly valid")
			}
		})
	}
}

func TestEnvelopeBindingRejectsStaleRuntimeSession(t *testing.T) {
	envelope := validRequestEnvelope()
	if err := envelope.ValidateBinding(testBinding); err != nil {
		t.Fatalf("valid binding: %v", err)
	}
	stale := testBinding
	stale.RunID = RunID("run_fedcba9876543210")
	if err := envelope.ValidateBinding(stale); !IsErrorCode(err, ErrorStaleSession) {
		t.Fatalf("stale binding error=%v", err)
	}
}

func TestEncodeDecodeFrameRoundTrip(t *testing.T) {
	envelope := validRequestEnvelope()
	envelope.Payload = json.RawMessage("{\"workspace_id\":\"ws_test\"}")
	data, err := EncodeFrame(envelope)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := DecodeFrame(data)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(decoded, envelope) {
		t.Fatalf("round trip drifted: got=%#v want=%#v", decoded, envelope)
	}
}

func TestCredentialTypesAreRedactedAndBootstrapTicketExpires(t *testing.T) {
	const ticketSecret = "desktop_ticket_secret_value"
	expiresAt := time.Now().UTC().Add(time.Minute)
	ticket, err := NewBootstrapTicket(ticketSecret, expiresAt)
	if err != nil {
		t.Fatal(err)
	}
	if !BootstrapTicketSingleUse || !ticket.ValidAt(expiresAt.Add(-time.Second)) || ticket.ValidAt(expiresAt) {
		t.Fatalf("bootstrap ticket lifecycle contract drifted")
	}
	assertSecretRedacted(t, ticketSecret, ticket, ticket.String(), fmt.Sprintf("%#v", ticket))

	const sessionSecret = "desktop_session_secret_value"
	credential, err := NewSessionCredential(sessionSecret)
	if err != nil {
		t.Fatal(err)
	}
	assertSecretRedacted(t, sessionSecret, credential, credential.String(), fmt.Sprintf("%#v", credential))

	for _, value := range []any{ticket, credential} {
		typ := reflect.TypeOf(value)
		for _, forbidden := range []string{"Value", "Raw", "Token", "Secret"} {
			if _, ok := typ.MethodByName(forbidden); ok {
				t.Fatalf("%s exposes raw secret getter %s", typ.Name(), forbidden)
			}
		}
	}
}

func TestProtocolErrorWireContractContainsNoInternalDetail(t *testing.T) {
	value := ProtocolError{Code: ErrorUnavailable, Message: "runtime unavailable", Retryable: true}
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	for _, forbidden := range []string{"detail", "stack", "cause", "token", "secret"} {
		if strings.Contains(strings.ToLower(text), forbidden) {
			t.Fatalf("protocol error leaked forbidden field %q: %s", forbidden, text)
		}
	}
	if err := value.Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestPublicWireModelsDoNotExposeSecretOrBrowserImplementationIdentifiers(t *testing.T) {
	types := []reflect.Type{
		reflect.TypeOf(Envelope{}),
		reflect.TypeOf(SessionBinding{}),
		reflect.TypeOf(RuntimeBinding{}),
		reflect.TypeOf(Hello{}),
		reflect.TypeOf(SessionInfo{}),
		reflect.TypeOf(HostCapabilities{}),
		reflect.TypeOf(SurfaceCapabilities{}),
		reflect.TypeOf(ProtocolError{}),
	}
	for _, typ := range types {
		for index := 0; index < typ.NumField(); index++ {
			field := typ.Field(index)
			name := strings.ToLower(field.Name + " " + field.Tag.Get("json"))
			for _, forbidden := range []string{"token", "secret", "cookie", "authorization", "credential", "cdp", "webview"} {
				if strings.Contains(name, forbidden) {
					t.Fatalf("%s.%s exposes forbidden wire identity %q", typ.Name(), field.Name, forbidden)
				}
			}
		}
	}

	host := HostCapabilities{
		Engine:      "webview2",
		ProfileID:   ProfileID("profile_0123456789abcdef"),
		MaxSurfaces: 8,
		Surface: SurfaceCapabilities{
			Navigate: true,
			Evaluate: true,
			Close:    true,
		},
	}
	if err := host.Validate(); err != nil {
		t.Fatal(err)
	}
	if !host.Surface.SupportsManagedChatGPT() {
		t.Fatal("complete managed ChatGPT surface capability was not recognized")
	}
}

func assertSecretRedacted(t *testing.T, secret string, value any, rendered ...string) {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	rendered = append(rendered, string(data))
	for _, text := range rendered {
		if strings.Contains(text, secret) {
			t.Fatalf("secret leaked through public formatting: %q", text)
		}
	}
}

func validRequestEnvelope() Envelope {
	envelope := boundEnvelope(KindRequest, ChannelControl)
	envelope.RequestID = RequestID("req_0123456789abcdef")
	envelope.Name = "status.overview"
	return envelope
}

func boundEnvelope(kind MessageKind, channel ChannelRole) Envelope {
	return Envelope{
		Version:   testBinding.Version,
		Kind:      kind,
		Channel:   channel,
		RuntimeID: testBinding.RuntimeID,
		RunID:     testBinding.RunID,
		TargetID:  testBinding.TargetID,
		SessionID: testBinding.SessionID,
	}
}
