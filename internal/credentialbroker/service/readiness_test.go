package service

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/credentialbroker/provision"
	"go.mewis.me/codemcp/internal/credentialbroker/vault"
)

type syntheticStorage struct {
	mu     sync.Mutex
	result error
	calls  int
}

type cancellingStorage struct {
	cancel context.CancelFunc
}

func (s cancellingStorage) Verify(context.Context) error {
	s.cancel()
	return nil
}

func (s *syntheticStorage) Verify(context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls++
	return s.result
}

func (s *syntheticStorage) failWith(err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.result = err
}

func TestStatusBootstrapCannotActivateCredentialBroker(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	verifier := &syntheticStorage{}
	runtime := NewRuntime(verifier)
	if got := runtime.Snapshot(); got.Transport != TransportOffline || got.Storage != StorageUnprovisioned || got.Ready {
		t.Fatalf("unexpected initial readiness: %+v", got)
	}
	runtime.ObserveStatusBootstrap(true)
	for _, online := range []bool{true, false, true} {
		runtime.ObserveStatusBootstrap(online)
		status, err := runtime.VerifyStorage(context.Background())
		if err != nil || status.Ready || status.Storage != StorageVerified {
			t.Fatalf("storage verification promoted bootstrap: status=%+v error=%v", status, err)
		}
		if (status.Transport == TransportStatusOnly) != online {
			t.Fatalf("transport observation lost: %+v", status)
		}
		if got := runtime.ProtocolStatus(); got.Version != credentialbroker.ProtocolVersion || got.State != credentialbroker.StatusNotReady {
			t.Fatalf("status-only protocol unexpectedly activated: %+v", got)
		}
	}
}

func TestStorageFailureRevokesObservedVerificationAndRedactsDiagnostics(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	verifier := &syntheticStorage{}
	runtime := NewRuntime(verifier)
	runtime.ObserveStatusBootstrap(true)
	if _, err := runtime.VerifyStorage(context.Background()); err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		failure    error
		state      StorageState
		classified error
	}{
		{provision.ErrIdentity, StorageLocked, ErrLocked},
		{provision.ErrUnprovisioned, StorageUnprovisioned, ErrUnprovisioned},
		{vault.ErrIntegrity, StorageIncompatible, ErrIncompatible},
		{errors.New("sensitive /operator/private/master.key"), StorageUnavailable, ErrUnavailable},
	}
	for _, test := range tests {
		verifier.failWith(test.failure)
		got, err := runtime.VerifyStorage(context.Background())
		if got.Storage != test.state || got.Ready || !errors.Is(err, test.classified) {
			t.Fatalf("failure did not fail closed: status=%+v error=%v", got, err)
		}
		response, jsonErr := json.Marshal(got)
		if jsonErr != nil || strings.Contains(string(response), "master.key") || strings.Contains(err.Error(), "master.key") {
			t.Fatalf("internal storage diagnostic leaked: %s %v", response, err)
		}
	}
	verifier.failWith(nil)
	if got, err := runtime.VerifyStorage(context.Background()); err != nil || got.Storage != StorageVerified || got.Ready {
		t.Fatalf("explicit re-verification failed: status=%+v error=%v", got, err)
	}
}

func TestMissingAndCancelledVerificationAreNotReady(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	var missing *Runtime
	if got, err := missing.VerifyStorage(context.Background()); !errors.Is(err, ErrUnprovisioned) || got.Ready {
		t.Fatalf("nil runtime not denied: %+v, %v", got, err)
	}
	if got, err := NewRuntime(nil).VerifyStorage(context.Background()); !errors.Is(err, ErrUnprovisioned) || got.Storage != StorageUnprovisioned {
		t.Fatalf("nil storage not denied: %+v, %v", got, err)
	}
	verifier := &syntheticStorage{}
	runtime := NewRuntime(verifier)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if got, err := runtime.VerifyStorage(ctx); !errors.Is(err, ErrUnavailable) || got.Storage != StorageUnavailable || got.Ready {
		t.Fatalf("cancelled storage probe not denied: %+v, %v", got, err)
	}
	verifier.mu.Lock()
	calls := verifier.calls
	verifier.mu.Unlock()
	if calls != 0 {
		t.Fatal("cancelled storage request consulted provider")
	}
	during, stop := context.WithCancel(context.Background())
	defer stop()
	concurrentCancellation := NewRuntime(cancellingStorage{cancel: stop})
	if got, err := concurrentCancellation.VerifyStorage(during); !errors.Is(err, ErrUnavailable) || got.Storage != StorageUnavailable || got.Ready {
		t.Fatalf("cancelled in-flight verification reported success: %+v, %v", got, err)
	}
}
