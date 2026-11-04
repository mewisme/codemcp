package secretstore

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestCredentialRegistryRefusesSymlinkedInitializedArtifacts(t *testing.T) {
	for _, filename := range []string{credentialRegistryName, credentialRegistryMarker} {
		t.Run(filename, func(t *testing.T) {
			root := newManagedRegistryRoot(t)
			registry, err := CreateCredentialRegistry(root)
			if err != nil {
				t.Fatal(err)
			}
			account := AccountName(DomainOAuth, "symlink-boundary")
			const value = "secret-cannot-be-replaced-by-linked-artifact"
			if _, err := registry.PutCredential(t.Context(), DomainOAuth, account, value, 0, "symlink-guard-request-0001"); err != nil {
				t.Fatal(err)
			}
			if err := registry.Close(); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(root, "state", filename)
			original := path + ".backed-up-for-test"
			if err := os.Rename(path, original); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(original, path); err != nil {
				_ = os.Rename(original, path)
				t.Skipf("symlink fixtures unavailable: %v", err)
			}
			if _, err := OpenCredentialRegistry(root); !errors.Is(err, ErrRegistryRecoveryRequired) {
				t.Fatalf("registry opened symlinked initialized %s: %v", filename, err)
			}
			if _, err := CreateCredentialRegistry(root); !errors.Is(err, ErrRegistryRecoveryRequired) {
				t.Fatalf("create path followed symlinked initialized %s: %v", filename, err)
			}
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(original, path); err != nil {
				t.Fatal(err)
			}
			recovered, err := OpenCredentialRegistry(root)
			if err != nil {
				t.Fatalf("restoring original artifact did not recover registry: %v", err)
			}
			defer recovered.Close()
			got, revision, err := recovered.GetCredential(t.Context(), DomainOAuth, account)
			if err != nil || got != value || revision != 1 {
				t.Fatalf("rejected symlink replaced or lost previous secret: revision=%d err=%v", revision, err)
			}
		})
	}
}

func TestCredentialRegistryRejectsUnsafeSQLiteSidecarPaths(t *testing.T) {
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		t.Run(suffix, func(t *testing.T) {
			root := newManagedRegistryRoot(t)
			registry, err := CreateCredentialRegistry(root)
			if err != nil {
				t.Fatal(err)
			}
			if err := registry.Close(); err != nil {
				t.Fatal(err)
			}
			sidecar := filepath.Join(root, "state", credentialRegistryName+suffix)
			if err := os.Remove(sidecar); err != nil && !errors.Is(err, os.ErrNotExist) {
				t.Fatal(err)
			}
			target := filepath.Join(root, "state", "outside-sqlite-sidecar")
			const sentinel = "not-a-valid-sqlite-sidecar"
			if err := os.WriteFile(target, []byte(sentinel), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(target, sidecar); err != nil {
				t.Skipf("symlink fixture unavailable: %v", err)
			}
			if _, err := OpenCredentialRegistry(root); !errors.Is(err, ErrRegistryRecoveryRequired) {
				t.Fatalf("credential registry accepted symlinked %s sidecar: %v", suffix, err)
			}
			contents, err := os.ReadFile(target)
			if err != nil || string(contents) != sentinel {
				t.Fatalf("rejected SQLite sidecar damaged redirected target: %v", err)
			}
			if err := os.Remove(sidecar); err != nil {
				t.Fatal(err)
			}
			recovered, err := OpenCredentialRegistry(root)
			if err != nil {
				t.Fatalf("unmodified registry failed to recover after removing sidecar symlink: %v", err)
			}
			if err := recovered.Close(); err != nil {
				t.Fatal(err)
			}
		})
	}
}
