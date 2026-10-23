package vault

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/provision"
)

func TestOpenProvisionedRequiresExistingProtectedDatabase(t *testing.T) {
	if _, err := OpenProvisioned(context.Background(), provision.Config{}, nil); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("vault was opened without an injected database and provisioned key: %v", err)
	}
	if err := validateSQLiteDatabasePath(context.Background(), nil, "relative.db"); !errors.Is(err, ErrIncompatible) {
		t.Fatalf("relative database path was accepted: %v", err)
	}
	if err := validateSQLiteDatabasePath(context.Background(), nil, filepath.Join(t.TempDir(), "vault.db")); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("missing database handle was accepted: %v", err)
	}
	if err := validateSQLiteDatabasePath(context.Background(), nil, "/unsafe/\x00/vault.db"); !errors.Is(err, ErrIncompatible) {
		t.Fatalf("NUL-bearing database path was accepted: %v", err)
	}
}

func TestVaultEraseKeyMaterialClearsDerivedKeys(t *testing.T) {
	vault := testVault()
	vault.eraseKeyMaterial()
	for _, material := range [][32]byte{
		vault.encryptionKey, vault.indexKey, vault.receiptKey, vault.verifierKey,
	} {
		if material != [32]byte{} {
			t.Fatal("broker key material was not erased")
		}
	}
}
