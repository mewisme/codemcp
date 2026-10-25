package credentialbroker

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestOperationEnvelopeAuthorityIsIndependent(t *testing.T) {
	key := []byte(strings.Repeat("k", 32))
	req := OperationEnvelope{Version: OperationEnvelopeVersion, Operation: "clear", Identity: OperationIdentity{Controller: "controller", Broker: "broker"}, Scope: OperationScope{Domain: "app", Account: "account", Name: "api"}, Nonce: strings.Repeat("a", 32), MAC: strings.Repeat("0", 64)}
	req.MAC = hex.EncodeToString(operationMAC(req, key))
	trusted := OperationAuthority{Identity: req.Identity, Scope: req.Scope, Key: key, AuthorizedOperations: map[string]bool{"clear": true}}
	if err := VerifyOperationEnvelope(req, trusted); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		mutate func(*OperationEnvelope, *OperationAuthority)
	}{
		{"missing-authority", func(_ *OperationEnvelope, a *OperationAuthority) { a.AuthorizedOperations = nil }},
		{"wrong-identity", func(_ *OperationEnvelope, a *OperationAuthority) { a.Identity.Controller = "other" }},
		{"wrong-scope", func(_ *OperationEnvelope, a *OperationAuthority) { a.Scope.Name = "other" }},
		{"tampered-operation", func(e *OperationEnvelope, _ *OperationAuthority) { e.Operation = "set" }},
		{"tampered-mac", func(e *OperationEnvelope, _ *OperationAuthority) { e.MAC = strings.Repeat("0", 64) }},
		{"weak-key", func(_ *OperationEnvelope, a *OperationAuthority) { a.Key = []byte("weak") }},
		{"no-nonce", func(e *OperationEnvelope, _ *OperationAuthority) { e.Nonce = "" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e, a := req, trusted
			tc.mutate(&e, &a)
			if err := VerifyOperationEnvelope(e, a); !errors.Is(err, ErrOperationDenied) {
				t.Fatalf("expected deny: %v", err)
			}
		})
	}
	noAuthority := trusted
	noAuthority.AuthorizedOperations = nil
	if err := VerifyOperationEnvelope(req, noAuthority); !errors.Is(err, ErrOperationDenied) {
		t.Fatal(err)
	}
}

func TestOperationEnvelopeRejectsAmbiguousMessages(t *testing.T) {
	e := OperationEnvelope{Version: 1, Operation: "clear", Identity: OperationIdentity{"controller", "broker"}, Scope: OperationScope{"domain", "account", "name"}, Nonce: strings.Repeat("a", 32), MAC: strings.Repeat("0", 64)}
	raw, _ := json.Marshal(e)
	if _, err := DecodeOperationEnvelope(raw); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{
		strings.Replace(string(raw), `"version":1`, `"version":1,"version":1`, 1),
		strings.Replace(string(raw), `"controller":"controller"`, `"controller":"controller","controller":"other"`, 1),
		strings.Replace(string(raw), `"name":"name"`, `"name":"name","secret":"plaintext"`, 1),
		strings.Replace(string(raw), `"operation":"clear"`, `"operation":"clear","authority":true`, 1),
		strings.Replace(string(raw), `"nonce":"`, `"nonce":null,"unused":"`, 1),
		string(raw) + "{}",
		strings.Repeat("x", MaxFrameBytes+1),
	} {
		if _, err := DecodeOperationEnvelope([]byte(bad)); !errors.Is(err, ErrProtocol) {
			t.Fatalf("accepted %q: %v", bad, err)
		}
	}
}
