package application

import (
	"errors"
	"testing"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/secretstore"
)

func TestBootstrapTokenRollbackDoesNotOverwriteNewCredential(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	restore := secretstore.UseMemoryForTesting()
	defer restore()
	root := configformat.RootPath()
	if err := auth.StoreToken(root, "mcp", "existing-credential"); err != nil {
		t.Fatal(err)
	}
	rollback, err := replaceAuthSecrets(root, map[string]string{"mcp": "staged-credential"})
	if err != nil {
		t.Fatal(err)
	}
	if err := auth.StoreToken(root, "mcp", "concurrently-changed"); err != nil {
		t.Fatal(err)
	}
	if err := rollback(); !errors.Is(err, auth.ErrStaleTokenMutation) {
		t.Fatalf("rollback did not reject a newer credential: %v", err)
	}
	if actual, err := auth.LoadToken(root, "mcp"); err != nil || actual != "concurrently-changed" {
		t.Fatal("stale rollback overwrote a newer stored credential")
	}
}

func TestBootstrapTokenRollbackRestoresPreviousCredential(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	restore := secretstore.UseMemoryForTesting()
	defer restore()
	root := configformat.RootPath()
	if err := auth.StoreToken(root, "mcp", "existing-credential"); err != nil {
		t.Fatal(err)
	}
	rollback, err := replaceAuthSecrets(root, map[string]string{"mcp": "staged-credential"})
	if err != nil {
		t.Fatal(err)
	}
	if err := rollback(); err != nil {
		t.Fatal(err)
	}
	if actual, err := auth.LoadToken(root, "mcp"); err != nil || actual != "existing-credential" {
		t.Fatal("rollback failed to restore the previous credential")
	}
}
