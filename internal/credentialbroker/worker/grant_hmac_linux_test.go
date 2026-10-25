//go:build linux

package worker

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func workerGrantFixture(t *testing.T) (*HMACGrantAuthority, GrantScope, []byte, string) {
	t.Helper()
	if os.Getuid() == 0 {
		t.Skip("requires an existing non-root broker UID; does not create host principals")
	}
	base, err := filepath.Abs("../../../.cm")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(base, 0700); err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp(base, "worker-grant-nonce-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	store, err := credentialbroker.NewDurableOperationNonceStore(dir, os.Getuid())
	if err != nil {
		t.Fatal(err)
	}
	key := bytes.Repeat([]byte{0x5a}, 32)
	scope := GrantScope{
		Operation: OperationVerify,
		BrokerUID: uint32(os.Getuid()), ControllerUID: uint32(os.Getuid() + 1),
		WorkspaceID: "test-workspace", AttemptID: "test-attempt",
		WorkspaceRoot: "/tmp/codemcp-test-workspace", Root: "/tmp/codemcp-staging/test-root",
		WorkerUID: uint32(os.Getuid() + 2), WorkerGID: uint32(os.Getgid() + 2),
	}
	a, err := NewHMACGrantAuthority(key, scope.BrokerUID, scope.ControllerUID, store)
	if err != nil {
		t.Fatal(err)
	}
	return a, scope, key, dir
}

func TestSignedWorkerGrantAuthenticatesExactScopeAndSingleUse(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a, scope, key, _ := workerGrantFixture(t)
	proof, err := NewSignedWorkerGrant(scope, key)
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithSignedWorkerGrant(context.Background(), proof)
	if err := a.AuthorizeWorkerGrant(ctx, scope); err != nil {
		t.Fatalf("correct scoped request denied: %v", err)
	}
	if err := a.AuthorizeWorkerGrant(ctx, scope); !errors.Is(err, ErrGrant) {
		t.Fatalf("replay accepted: %v", err)
	}
	for _, mutate := range []func(*GrantScope){
		func(s *GrantScope) { s.Operation = OperationRelease },
		func(s *GrantScope) { s.Root = "/tmp/codemcp-staging/other-root" },
		func(s *GrantScope) { s.WorkspaceID = "other-workspace" },
		func(s *GrantScope) { s.AttemptID = "other-attempt" },
		func(s *GrantScope) { s.WorkspaceRoot = "/tmp/other-workspace" },
		func(s *GrantScope) { s.WorkerUID++ },
		func(s *GrantScope) { s.WorkerGID++ },
		func(s *GrantScope) { s.ControllerUID++ },
		func(s *GrantScope) { s.BrokerUID++ },
	} {
		changed := scope
		mutate(&changed)
		fresh, err := NewSignedWorkerGrant(scope, key)
		if err != nil {
			t.Fatal(err)
		}
		if err := a.AuthorizeWorkerGrant(WithSignedWorkerGrant(context.Background(), fresh), changed); !errors.Is(err, ErrGrant) {
			t.Fatalf("scope mutation accepted: %+v", changed)
		}
	}
}

func TestSignedWorkerGrantRejectsForgeryExpiryAndNil(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a, scope, key, _ := workerGrantFixture(t)
	good, err := NewSignedWorkerGrant(scope, key)
	if err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*SignedWorkerGrant){
		func(g *SignedWorkerGrant) { g.MAC = string(bytes.Repeat([]byte{'a'}, 64)) },
		func(g *SignedWorkerGrant) { g.Nonce = string(bytes.Repeat([]byte{'f'}, 32)) },
		func(g *SignedWorkerGrant) { g.ExpiresAt = g.IssuedAt + 3600 },
		func(g *SignedWorkerGrant) { g.IssuedAt += 3600 },
		func(g *SignedWorkerGrant) { g.ExpiresAt = g.IssuedAt - 1 },
		func(g *SignedWorkerGrant) { g.Version++ },
		func(g *SignedWorkerGrant) { g.Scope.Operation = OperationProvision },
	} {
		changed := good
		change(&changed)
		if err := a.AuthorizeWorkerGrant(WithSignedWorkerGrant(context.Background(), changed), scope); !errors.Is(err, ErrGrant) {
			t.Fatalf("modified proof accepted: %+v", changed)
		}
	}
	ctx, cancel := context.WithCancel(WithSignedWorkerGrant(context.Background(), good))
	cancel()
	if err := a.AuthorizeWorkerGrant(ctx, scope); !errors.Is(err, ErrGrant) {
		t.Fatalf("cancelled grant accepted: %v", err)
	}
	if err := a.AuthorizeWorkerGrant(context.Background(), scope); !errors.Is(err, ErrGrant) {
		t.Fatalf("missing grant accepted: %v", err)
	}
	a.now = func() time.Time { return time.Unix(good.ExpiresAt+1, 0) }
	if err := a.AuthorizeWorkerGrant(WithSignedWorkerGrant(context.Background(), good), scope); !errors.Is(err, ErrGrant) {
		t.Fatalf("expired grant accepted: %v", err)
	}
	var absent *HMACGrantAuthority
	if err := absent.AuthorizeWorkerGrant(context.Background(), scope); !errors.Is(err, ErrGrant) {
		t.Fatalf("nil grant authority accepted: %v", err)
	}
	store := a.nonces.(*credentialbroker.DurableOperationNonceStore)
	if _, err := NewHMACGrantAuthority([]byte("short"), scope.BrokerUID, scope.ControllerUID, store); !errors.Is(err, ErrGrant) {
		t.Fatalf("short signing key accepted: %v", err)
	}
	if _, err := NewHMACGrantAuthority(key, scope.BrokerUID, scope.BrokerUID, store); !errors.Is(err, ErrGrant) {
		t.Fatalf("shared broker/controller principal accepted: %v", err)
	}
	if _, err := NewHMACGrantAuthority(key, scope.BrokerUID, scope.ControllerUID, nil); !errors.Is(err, ErrGrant) {
		t.Fatalf("missing durable store accepted: %v", err)
	}
}

func TestSignedWorkerGrantPersistsNonceAcrossAuthorityRestartAndConcurrentCalls(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a, scope, key, nonceDir := workerGrantFixture(t)
	proof, err := NewSignedWorkerGrant(scope, key)
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithSignedWorkerGrant(context.Background(), proof)
	var wg sync.WaitGroup
	var mu sync.Mutex
	success := 0
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			err := a.AuthorizeWorkerGrant(ctx, scope)
			mu.Lock()
			defer mu.Unlock()
			if err == nil {
				success++
			} else if !errors.Is(err, ErrGrant) {
				t.Errorf("unexpected concurrent grant result: %v", err)
			}
		}()
	}
	wg.Wait()
	if success != 1 {
		t.Fatalf("replay accepted in %d concurrent callers", success)
	}
	reopenedStore, err := credentialbroker.NewDurableOperationNonceStore(nonceDir, os.Getuid())
	if err != nil {
		t.Fatal(err)
	}
	restarted, err := NewHMACGrantAuthority(key, scope.BrokerUID, scope.ControllerUID, reopenedStore)
	if err != nil {
		t.Fatal(err)
	}
	if err := restarted.AuthorizeWorkerGrant(ctx, scope); !errors.Is(err, ErrGrant) {
		t.Fatalf("restarted verifier replay accepted: %v", err)
	}
}
