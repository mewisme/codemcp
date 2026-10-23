package service

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/provision"
	"go.mewis.me/codemcp/internal/credentialbroker/vault"
)

type denyEveryOperation struct{}

func (denyEveryOperation) AuthorizeScoped(context.Context, Operation, vault.Scope) error {
	return errors.New("denied with sensitive broker-internal context")
}

func TestProviderRequiresExternalDatabaseAndProvisioning(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if _, err := NewProvisionedProvider(provision.Config{}, nil, nil); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("nil SQLite database accepted: %v", err)
	}
	if _, err := NewProvisionedProvider(provision.Config{AllowMissingDatabase: true}, &sql.DB{}, nil); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("missing database provisioning accepted: %v", err)
	}
	p, err := NewProvisionedProvider(provision.Config{}, &sql.DB{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Verify(context.Background()); !errors.Is(err, ErrLocked) && !errors.Is(err, ErrUnavailable) {
		t.Fatalf("unprovisioned broker identity accepted: %v", err)
	}
	if _, err := p.BindScope(vault.Scope{Domain: "auth", Account: "synthetic", Name: "token"}); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("missing authorizer accepted: %v", err)
	}
}

func TestScopedOperationsDenyBeforeStorageAndNeverReturnPlaintext(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	p, err := NewProvisionedProvider(provision.Config{}, &sql.DB{}, denyEveryOperation{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.BindScope(vault.Scope{}); !errors.Is(err, vault.ErrInvalidRequest) {
		t.Fatalf("empty scope was accepted: %v", err)
	}
	operations, err := p.BindScope(vault.Scope{Domain: "auth", Account: "synthetic", Name: "token"})
	if err != nil {
		t.Fatal(err)
	}
	if state, err := operations.State(context.Background()); state != (vault.State{}) || !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("unauthorized read leaked state: %+v, %v", state, err)
	}
	secret := vault.NewSecret([]byte("synthetic-secret-value"))
	defer secret.Erase()
	if result, err := operations.Set(context.Background(), vault.Expected{}, "synthetic-request", secret); result != (vault.Result{}) || !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("unauthorized write leaked state: %+v, %v", result, err)
	}
	if result, err := operations.Register(context.Background(), "synthetic-request"); result != (vault.Result{}) || !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("unauthorized registration leaked state: %+v, %v", result, err)
	}
}

func TestKeyIdentityIsPurposeSeparatedAndBufferErased(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	var first, second [32]byte
	first[0] = 1
	second[0] = 2
	firstIdentity := keyIdentity(&first)
	secondIdentity := keyIdentity(&second)
	if firstIdentity == secondIdentity || firstIdentity == ([32]byte{}) {
		t.Fatal("distinct external provisioned keys were not distinguished")
	}
	clearKey(&first)
	if first != ([32]byte{}) {
		t.Fatal("key buffer was not erased")
	}
}

func TestPinnedIdentityRejectsKeyOrDatabaseReplacement(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	root := t.TempDir()
	first := filepath.Join(root, "first.sqlite")
	second := filepath.Join(root, "second.sqlite")
	for _, path := range []string{first, second} {
		if err := os.WriteFile(path, []byte("synthetic"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	firstInfo, err := os.Lstat(first)
	if err != nil {
		t.Fatal(err)
	}
	secondInfo, err := os.Lstat(second)
	if err != nil {
		t.Fatal(err)
	}
	var firstKey, secondKey [32]byte
	firstKey[0] = 1
	secondKey[0] = 2
	for _, test := range []struct {
		name string
		key  [32]byte
		db   os.FileInfo
	}{
		{name: "key replaced", key: keyIdentity(&secondKey), db: firstInfo},
		{name: "database replaced", key: keyIdentity(&firstKey), db: secondInfo},
	} {
		t.Run(test.name, func(t *testing.T) {
			provider := &ProvisionedProvider{}
			if err := provider.acceptIdentity(keyIdentity(&firstKey), firstInfo); err != nil {
				t.Fatal(err)
			}
			if err := provider.acceptIdentity(keyIdentity(&firstKey), firstInfo); err != nil {
				t.Fatalf("unchanged identity rejected: %v", err)
			}
			if err := provider.acceptIdentity(test.key, test.db); !errors.Is(err, ErrIncompatible) || !provider.invalidated {
				t.Fatalf("replacement was not fenced: %v", err)
			}
			if err := provider.acceptIdentity(keyIdentity(&firstKey), firstInfo); !errors.Is(err, ErrIncompatible) {
				t.Fatalf("identity mismatch silently re-enabled: %v", err)
			}
		})
	}
}
