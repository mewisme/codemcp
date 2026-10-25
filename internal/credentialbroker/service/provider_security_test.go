package service

import (
	"context"
	"database/sql"
	"errors"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/provision"
	"go.mewis.me/codemcp/internal/credentialbroker/vault"
)

type cancelingAuthorizer struct {
	cancel context.CancelFunc
	calls  int
}

func (a *cancelingAuthorizer) AuthorizeScoped(_ context.Context, _ Operation, _ vault.Scope) error {
	a.calls++
	a.cancel()
	return nil
}

func TestScopedOperationsRejectCancellationDuringAuthorization(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	ctx, cancel := context.WithCancel(context.Background())
	authorizer := &cancelingAuthorizer{cancel: cancel}
	provider, err := NewProvisionedProvider(provision.Config{}, &sql.DB{}, authorizer)
	if err != nil {
		t.Fatal(err)
	}
	operations, err := provider.BindScope(vault.Scope{Domain: "auth", Account: "synthetic", Name: "token"})
	if err != nil {
		t.Fatal(err)
	}
	if state, err := operations.State(ctx); state != (vault.State{}) || !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("cancelled authorization returned state or wrong status: %+v, %v", state, err)
	}
	if authorizer.calls != 1 {
		t.Fatalf("authorization calls = %d", authorizer.calls)
	}
	if provider.bound || provider.v != nil {
		t.Fatal("cancellation reached storage verification")
	}
}

func TestScopedOperationsRejectCancelledContextWithoutAuthorization(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	authorizer := &cancelingAuthorizer{cancel: cancel}
	provider, err := NewProvisionedProvider(provision.Config{}, &sql.DB{}, authorizer)
	if err != nil {
		t.Fatal(err)
	}
	operations, err := provider.BindScope(vault.Scope{Domain: "auth", Account: "synthetic", Name: "token"})
	if err != nil {
		t.Fatal(err)
	}
	if result, err := operations.Register(ctx, "cancelled"); result != (vault.Result{}) || !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("cancelled registration returned result or wrong status: %+v, %v", result, err)
	}
	if authorizer.calls != 0 {
		t.Fatal("authorization invoked for cancelled context")
	}
}
