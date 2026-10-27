package worker

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

const signedWorkerGrantVersion = 1
const workerGrantMaxLifetime = 90 * time.Second

type SignedWorkerGrant struct {
	Version   int        `json:"version"`
	Scope     GrantScope `json:"scope"`
	Nonce     string     `json:"nonce"`
	IssuedAt  int64      `json:"issued_at"`
	ExpiresAt int64      `json:"expires_at"`
	MAC       string     `json:"mac"`
}

type signedWorkerGrantContextKey struct{}

type signedWorkerGrantSet []SignedWorkerGrant

// WithSignedWorkerGrant carries untrusted proof until an authenticated broker
// validates the signature, exact requested scope and durable replay marker.
func WithSignedWorkerGrant(ctx context.Context, grant SignedWorkerGrant) context.Context {
	if ctx == nil {
		return nil
	}
	grants := grantsFromContext(ctx)
	grants = append(grants, grant)
	return context.WithValue(ctx, signedWorkerGrantContextKey{}, signedWorkerGrantSet(grants))
}

func WorkerGrantForScope(ctx context.Context, scope GrantScope) (SignedWorkerGrant, error) {
	if ctx == nil || ctx.Err() != nil || !validSignedGrantScope(scope) {
		return SignedWorkerGrant{}, ErrGrant
	}
	var match SignedWorkerGrant
	count := 0
	for _, grant := range grantsFromContext(ctx) {
		if grant.Scope == scope {
			match = grant
			count++
		}
	}
	if count != 1 {
		return SignedWorkerGrant{}, ErrGrant
	}
	return match, nil
}

func grantsFromContext(ctx context.Context) []SignedWorkerGrant {
	if ctx == nil {
		return nil
	}
	switch grants := ctx.Value(signedWorkerGrantContextKey{}).(type) {
	case signedWorkerGrantSet:
		return append([]SignedWorkerGrant(nil), grants...)
	case SignedWorkerGrant:
		return []SignedWorkerGrant{grants}
	default:
		return nil
	}
}

type HMACGrantAuthority struct {
	mu            sync.RWMutex
	key           [32]byte
	brokerUID     uint32
	controllerUID uint32
	nonces        credentialbroker.OperationNonceConsumer
	now           func() time.Time
}

func NewHMACGrantAuthority(key []byte, brokerUID, controllerUID uint32, nonces *credentialbroker.DurableOperationNonceStore) (*HMACGrantAuthority, error) {
	if len(key) != 32 || brokerUID == 0 || controllerUID == 0 || brokerUID == controllerUID || nonces == nil {
		return nil, ErrGrant
	}
	return newHMACGrantAuthority(key, brokerUID, controllerUID, nonces), nil
}

func newHMACGrantAuthority(key []byte, brokerUID, controllerUID uint32, nonces credentialbroker.OperationNonceConsumer) *HMACGrantAuthority {
	a := &HMACGrantAuthority{brokerUID: brokerUID, controllerUID: controllerUID, nonces: nonces, now: time.Now}
	copy(a.key[:], key)
	return a
}

// NewSignedWorkerGrant is only for the trusted controller that holds the
// separately provisioned signing key. It never grants native readiness.
func NewSignedWorkerGrant(scope GrantScope, key []byte) (SignedWorkerGrant, error) {
	if !validSignedGrantScope(scope) || len(key) != 32 {
		return SignedWorkerGrant{}, ErrGrant
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return SignedWorkerGrant{}, ErrGrant
	}
	now := time.Now().Unix()
	grant := SignedWorkerGrant{
		Version: signedWorkerGrantVersion, Scope: scope,
		Nonce: hex.EncodeToString(nonce[:]), IssuedAt: now, ExpiresAt: now + int64(workerGrantMaxLifetime/time.Second),
	}
	grant.MAC = hex.EncodeToString(workerGrantMAC(grant, key))
	return grant, nil
}

func validSignedGrantScope(scope GrantScope) bool {
	switch scope.Operation {
	case OperationLaunch:
		if len(scope.CommandDigest) != 64 || strings.Trim(scope.CommandDigest, "0123456789abcdef") != "" {
			return false
		}
	case OperationProvision, OperationVerify, OperationRelease:
		if scope.CommandDigest != "" {
			return false
		}
	default:
		return false
	}
	if scope.BrokerSID != "" || scope.ControllerSID != "" || scope.HelperSID != "" || scope.WorkerSID != "" {
		cfg := Config{BrokerSID: scope.BrokerSID, ControllerSID: scope.ControllerSID, HelperSID: scope.HelperSID, BrokerUID: scope.BrokerUID, ControllerUID: scope.ControllerUID}
		if validateResourcePrincipals(cfg, Request{WorkerSID: scope.WorkerSID, WorkerUID: scope.WorkerUID, WorkerGID: scope.WorkerGID}) != nil {
			return false
		}
	} else if scope.BrokerUID == 0 || scope.BrokerUID == ^uint32(0) || scope.ControllerUID == 0 || scope.ControllerUID == ^uint32(0) || scope.BrokerUID == scope.ControllerUID ||
		scope.WorkerUID == 0 || scope.WorkerUID == ^uint32(0) || scope.WorkerGID == 0 || scope.WorkerGID == ^uint32(0) || scope.WorkerUID == scope.BrokerUID || scope.WorkerUID == scope.ControllerUID {
		return false
	}
	if len(scope.WorkspaceID) == 0 || len(scope.WorkspaceID) > 128 ||
		len(scope.AttemptID) == 0 || len(scope.AttemptID) > 128 ||
		!canonicalPath(scope.Root) || !canonicalPath(scope.WorkspaceRoot) ||
		pathsOverlap(scope.Root, scope.WorkspaceRoot) {
		return false
	}
	return true
}

func workerGrantMAC(grant SignedWorkerGrant, key []byte) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte("codemcp/worker-grant/v1\x00"))
	canonical := struct {
		Version   int        `json:"version"`
		Scope     GrantScope `json:"scope"`
		Nonce     string     `json:"nonce"`
		IssuedAt  int64      `json:"issued_at"`
		ExpiresAt int64      `json:"expires_at"`
	}{grant.Version, grant.Scope, grant.Nonce, grant.IssuedAt, grant.ExpiresAt}
	data, _ := json.Marshal(canonical)
	_, _ = mac.Write(data)
	return mac.Sum(nil)
}

func (a *HMACGrantAuthority) AuthorizeWorkerGrant(ctx context.Context, scope GrantScope) error {
	if a == nil {
		return ErrGrant
	}
	a.mu.RLock()
	defer a.mu.RUnlock()
	if a.nonces == nil || ctx == nil || ctx.Err() != nil || a.now == nil ||
		scope.BrokerSID != "" || scope.ControllerSID != "" || scope.HelperSID != "" || scope.WorkerSID != "" || !validSignedGrantScope(scope) || scope.BrokerUID != a.brokerUID || scope.ControllerUID != a.controllerUID {
		return ErrGrant
	}
	proof, err := WorkerGrantForScope(ctx, scope)
	if err != nil || proof.Version != signedWorkerGrantVersion || proof.Scope != scope ||
		proof.ExpiresAt <= proof.IssuedAt || proof.ExpiresAt-proof.IssuedAt > int64(workerGrantMaxLifetime/time.Second) {
		return ErrGrant
	}
	now := a.now().Unix()
	if proof.IssuedAt > now+5 || proof.ExpiresAt < now {
		return ErrGrant
	}
	if len(proof.Nonce) != 32 || len(proof.MAC) != 64 {
		return ErrGrant
	}
	nonce, nerr := hex.DecodeString(proof.Nonce)
	provided, merr := hex.DecodeString(proof.MAC)
	if nerr != nil || merr != nil || hex.EncodeToString(nonce) != proof.Nonce ||
		hex.EncodeToString(provided) != proof.MAC || !hmac.Equal(provided, workerGrantMAC(proof, a.key[:])) {
		return ErrGrant
	}
	var parsed [16]byte
	copy(parsed[:], nonce)
	identity := credentialbroker.OperationIdentity{
		Controller: fmt.Sprintf("uid:%d", a.controllerUID), Broker: fmt.Sprintf("uid:%d", a.brokerUID),
	}
	if err := a.nonces.ConsumeOperationNonce(ctx, identity, parsed); err != nil || ctx.Err() != nil {
		return ErrGrant
	}
	return nil
}

func (a *HMACGrantAuthority) Close() {
	if a != nil {
		a.mu.Lock()
		defer a.mu.Unlock()
		clear(a.key[:])
		a.nonces = nil
		a.now = nil
	}
}

var _ GrantAuthority = (*HMACGrantAuthority)(nil)
