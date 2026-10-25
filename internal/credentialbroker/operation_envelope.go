package credentialbroker

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
)

const OperationEnvelopeVersion = 1

var ErrOperationDenied = errors.New("credential broker: scoped operation denied")

type OperationIdentity struct {
	Controller string `json:"controller"`
	Broker     string `json:"broker"`
}

type OperationScope struct {
	Domain  string `json:"domain"`
	Account string `json:"account"`
	Name    string `json:"name"`
}

type OperationEnvelope struct {
	Version   int               `json:"version"`
	Operation string            `json:"operation"`
	Identity  OperationIdentity `json:"identity"`
	Scope     OperationScope    `json:"scope"`
	Nonce     string            `json:"nonce"`
	MAC       string            `json:"mac"`
}

type OperationAuthority struct {
	Identity             OperationIdentity
	Scope                OperationScope
	Key                  []byte
	AuthorizedOperations map[string]bool
}

func validOperationToken(s string, max int) bool {
	if len(s) == 0 || len(s) > max {
		return false
	}
	for _, r := range s {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.' || r == ':' || r == '/') {
			return false
		}
	}
	return true
}

func validOperationFields(e OperationEnvelope) bool {
	if e.Version != OperationEnvelopeVersion || !validOperationToken(e.Operation, 32) || !validOperationToken(e.Identity.Controller, 128) || !validOperationToken(e.Identity.Broker, 128) || e.Identity.Controller == e.Identity.Broker || !validOperationToken(e.Scope.Domain, 128) || !validOperationToken(e.Scope.Account, 128) || !validOperationToken(e.Scope.Name, 128) || len(e.Nonce) != 32 || len(e.MAC) != 64 {
		return false
	}
	_, nonceErr := hex.DecodeString(e.Nonce)
	_, macErr := hex.DecodeString(e.MAC)
	return nonceErr == nil && macErr == nil && strings.ToLower(e.Nonce) == e.Nonce && strings.ToLower(e.MAC) == e.MAC
}

func operationMAC(e OperationEnvelope, key []byte) []byte {
	mac := hmac.New(sha256.New, key)
	fields := []string{"credentialbroker/operation/v1", e.Operation, e.Identity.Controller, e.Identity.Broker, e.Scope.Domain, e.Scope.Account, e.Scope.Name, e.Nonce}
	for _, f := range fields {
		mac.Write([]byte{byte(len(f) >> 8), byte(len(f))})
		mac.Write([]byte(f))
	}
	return mac.Sum(nil)
}

// VerifyOperationEnvelope authenticates the envelope but never grants authority from its contents.
// The caller must obtain identity, scope and authorized operations from a separate trusted source.
func VerifyOperationEnvelope(e OperationEnvelope, trusted OperationAuthority) error {
	if !validOperationFields(e) || len(trusted.Key) < 32 || !trusted.AuthorizedOperations[e.Operation] {
		return ErrOperationDenied
	}
	if !validOperationToken(trusted.Identity.Controller, 128) || !validOperationToken(trusted.Identity.Broker, 128) || !validOperationToken(trusted.Scope.Domain, 128) || !validOperationToken(trusted.Scope.Account, 128) || !validOperationToken(trusted.Scope.Name, 128) {
		return ErrOperationDenied
	}
	if e.Identity != trusted.Identity || e.Scope != trusted.Scope {
		return ErrOperationDenied
	}
	received, err := hex.DecodeString(e.MAC)
	if err != nil || !hmac.Equal(received, operationMAC(e, trusted.Key)) {
		return ErrOperationDenied
	}
	return nil
}

// DecodeOperationEnvelope enforces exact fields, rejecting unknown and duplicate JSON members.
func DecodeOperationEnvelope(data []byte) (OperationEnvelope, error) {
	var e OperationEnvelope
	if len(data) == 0 || len(data) > MaxFrameBytes {
		return e, ErrProtocol
	}
	var top map[string]json.RawMessage
	if err := decodeExactObject(data, []string{"version", "operation", "identity", "scope", "nonce", "mac"}, &top); err != nil {
		return e, err
	}
	if err := decodeExactObject(top["identity"], []string{"controller", "broker"}, nil); err != nil {
		return e, err
	}
	if err := decodeExactObject(top["scope"], []string{"domain", "account", "name"}, nil); err != nil {
		return e, err
	}
	if err := json.Unmarshal(data, &e); err != nil || !validOperationFields(e) {
		return OperationEnvelope{}, ErrProtocol
	}
	return e, nil
}
