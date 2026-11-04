package service

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/secretstore"
)

func TestDevelopmentRebuildPreservesRealEncryptedCredentialRegistry(t *testing.T) {
	sourceRoot := writeDevelopmentSourceFixture(t)
	originalDirectory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(sourceRoot); err != nil {
		t.Fatal(err)
	}
	// Restore the process CWD before the fixture's TempDir cleanup executes,
	// including on Windows where an open directory cannot be removed.
	t.Cleanup(func() { _ = os.Chdir(originalDirectory) })
	t.Setenv("PWD", sourceRoot)
	configRoot := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, configRoot)
	if err := config.SaveAt(configRoot, config.Default()); err != nil {
		t.Fatal(err)
	}
	if err := configformat.MarkRoot(configRoot); err != nil {
		t.Fatal(err)
	}

	account := secretstore.AccountName(secretstore.DomainTunnel, "runtime-key")
	const secret = "rebuild-must-not-rotate-master-key-or-credential"
	if err := secretstore.New(configRoot).Put(account, secret); err != nil {
		t.Fatal(err)
	}
	vault, err := secretstore.CreateCredentialRegistry(configRoot)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := vault.PutCredential(t.Context(), secretstore.DomainTunnel, account,
		secret, 0, "development-restart-credential-0001"); err != nil {
		t.Fatal(err)
	}
	if err := vault.Close(); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(configRoot, "state", "secrets", ".master.key")
	markerPath := filepath.Join(configRoot, "state", "credentials.initialized")
	key, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	marker, err := os.ReadFile(markerPath)
	if err != nil {
		t.Fatal(err)
	}
	verify := func(stage int) {
		t.Helper()
		if gotKey, err := os.ReadFile(keyPath); err != nil || !bytes.Equal(gotKey, key) {
			t.Fatalf("rebuild %d modified the pinned master key: %v", stage, err)
		}
		if gotMarker, err := os.ReadFile(markerPath); err != nil || !bytes.Equal(gotMarker, marker) {
			t.Fatalf("rebuild %d modified SQLite registry identity: %v", stage, err)
		}
		if got, err := secretstore.New(configRoot).Get(account); err != nil || got != secret {
			t.Fatalf("rebuild %d lost released encrypted file secret: %v", stage, err)
		}
		opened, err := secretstore.OpenCredentialRegistry(configRoot)
		if err != nil {
			t.Fatal(err)
		}
		got, revision, err := opened.GetCredential(t.Context(), secretstore.DomainTunnel, account)
		if err != nil || revision != 1 || got != secret {
			t.Fatalf("rebuild %d lost SQLite encrypted revision: rev=%d value_match=%t err=%v", stage, revision, got == secret, err)
		}
		if _, err := opened.VerifyIntegrity(t.Context()); err != nil {
			t.Fatalf("rebuild %d corrupted SQLite history: %v", stage, err)
		}
		if err := opened.Close(); err != nil {
			t.Fatal(err)
		}
	}
	verify(0)

	transient := filepath.Join(t.TempDir(), "go-build-first", "b001", "exe", "cm")
	if err := os.MkdirAll(filepath.Dir(transient), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(transient, []byte("source-initial-build"), 0755); err != nil {
		t.Fatal(err)
	}
	prepared, err := PrepareManagedBinary(configRoot, transient)
	if err != nil {
		t.Fatal(err)
	}
	original, err := NewSpec(configRoot, prepared, ScopeUser, Account{Username: "synthetic-user"})
	if err != nil {
		t.Fatal(err)
	}
	previous := prepared
	for restart := 1; restart <= 3; restart++ {
		installDevelopmentBuildFakes(t, []byte(fmt.Sprintf("source-rebuild-%d", restart)))
		next, err := PrepareManagedRestartBinaryContext(t.Context(), configRoot, previous)
		if err != nil {
			t.Fatal(err)
		}
		if next == previous {
			t.Fatalf("rebuild %d replaced rather than staged the active executable", restart)
		}
		if _, err := os.Stat(previous); err != nil {
			t.Fatalf("rebuild %d pruned previously active binary: %v", restart, err)
		}
		spec, err := NewSpec(configRoot, next, ScopeUser, original.Account)
		if err != nil {
			t.Fatal(err)
		}
		if spec.ID != original.ID || spec.ConfigRoot != original.ConfigRoot {
			t.Fatalf("rebuild %d altered installed service identity", restart)
		}
		verify(restart)
		previous = next
	}
	// A failed development rebuild must not prune the last running binary or
	// replace source credentials, even when its frontend stage succeeded.
	lastCommand := developmentCommand
	developmentCommand = func(ctx context.Context, dir, name string, args ...string) (string, error) {
		if name == "go" {
			return "synthetic rebuild failure", errors.New("failed to rebuild runtime")
		}
		return lastCommand(ctx, dir, name, args...)
	}
	defer func() { developmentCommand = lastCommand }()
	if _, err := PrepareManagedRestartBinaryContext(t.Context(), configRoot, previous); err == nil {
		t.Fatal("failed development rebuild was promoted as a running executable")
	}
	if _, err := os.Stat(previous); err != nil {
		t.Fatalf("failed rebuild removed the last staged executable: %v", err)
	}
	verify(4)
}
