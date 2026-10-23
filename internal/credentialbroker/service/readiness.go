package service

import (
	"context"
	"errors"
	"sync"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/credentialbroker/provision"
	"go.mewis.me/codemcp/internal/credentialbroker/vault"
)

var (
	ErrUnprovisioned = errors.New("credential broker service: external provisioning required")
	ErrLocked        = errors.New("credential broker service: protected identity or access unverified")
	ErrUnavailable   = errors.New("credential broker service: protected storage unavailable")
	ErrIncompatible  = errors.New("credential broker service: protected storage identity or format incompatible")
	ErrUnauthorized  = errors.New("credential broker service: authenticated scoped authorization required")
)

type TransportState string

const (
	TransportOffline    TransportState = "offline"
	TransportStatusOnly TransportState = "status_only"
)

type StorageState string

const (
	StorageUnprovisioned StorageState = "unprovisioned"
	StorageVerified      StorageState = "storage_verified"
	StorageLocked        StorageState = "locked"
	StorageUnavailable   StorageState = "unavailable"
	StorageIncompatible  StorageState = "incompatible"
)

type Health struct {
	Transport TransportState `json:"transport"`
	Storage   StorageState   `json:"storage"`
	Ready     bool           `json:"ready"`
}

type StorageVerifier interface {
	Verify(context.Context) error
}

// Runtime intentionally has no transition to READY. Storage checks alone do not
// establish authenticated credential IPC, worker isolation, or native launch grants.
type Runtime struct {
	mu           sync.RWMutex
	verification sync.Mutex
	storage      StorageVerifier
	transport    TransportState
	storageState StorageState
}

func NewRuntime(storage StorageVerifier) *Runtime {
	return &Runtime{storage: storage, transport: TransportOffline, storageState: StorageUnprovisioned}
}

func (r *Runtime) ObserveStatusBootstrap(online bool) {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.transport = TransportOffline
	if online {
		r.transport = TransportStatusOnly
	}
}

func (r *Runtime) Snapshot() Health {
	if r == nil {
		return Health{Transport: TransportOffline, Storage: StorageUnprovisioned}
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	return Health{Transport: r.transport, Storage: r.storageState}
}

func (r *Runtime) VerifyStorage(ctx context.Context) (Health, error) {
	if r == nil {
		return Health{Transport: TransportOffline, Storage: StorageUnprovisioned}, ErrUnprovisioned
	}
	r.verification.Lock()
	defer r.verification.Unlock()
	var err error
	if r.storage == nil {
		err = ErrUnprovisioned
	} else if ctx == nil {
		err = ErrUnavailable
	} else if ctx.Err() != nil {
		err = ErrUnavailable
	} else {
		err = classifyStorageError(r.storage.Verify(ctx))
		if ctx.Err() != nil {
			err = ErrUnavailable
		}
	}
	r.mu.Lock()
	switch {
	case err == nil:
		r.storageState = StorageVerified
	case errors.Is(err, ErrUnprovisioned):
		r.storageState = StorageUnprovisioned
	case errors.Is(err, ErrLocked):
		r.storageState = StorageLocked
	case errors.Is(err, ErrIncompatible):
		r.storageState = StorageIncompatible
	default:
		r.storageState = StorageUnavailable
	}
	health := Health{Transport: r.transport, Storage: r.storageState}
	r.mu.Unlock()
	return health, err
}

func (r *Runtime) ProtocolStatus() credentialbroker.Status {
	return credentialbroker.Status{Version: credentialbroker.ProtocolVersion, State: credentialbroker.StatusNotReady}
}

func classifyStorageError(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, ErrUnprovisioned), errors.Is(err, provision.ErrUnprovisioned), errors.Is(err, vault.ErrUnprovisioned), errors.Is(err, vault.ErrNotInitialized):
		return ErrUnprovisioned
	case errors.Is(err, ErrLocked), errors.Is(err, provision.ErrIdentity), errors.Is(err, provision.ErrUnsafePath):
		return ErrLocked
	case errors.Is(err, ErrIncompatible), errors.Is(err, provision.ErrIncompatible), errors.Is(err, vault.ErrIncompatible), errors.Is(err, vault.ErrIntegrity):
		return ErrIncompatible
	default:
		return ErrUnavailable
	}
}
