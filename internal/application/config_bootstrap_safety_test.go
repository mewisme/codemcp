package application

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/secretstore"
)

func TestForceInitializeReturnsCommittedTokenWhenRuntimeReloadFails(t *testing.T) {
	root := isolatedAuthRoot(t)
	initial, err := Initialize(InitOptions{})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "reload unavailable", http.StatusInternalServerError)
	}))
	defer server.Close()
	writeRuntimeState(t, root, runtimecontrol.State{
		PID: os.Getpid(), Address: strings.TrimPrefix(server.URL, "http://"), Token: "test", ConfigRoot: root,
	})
	rotated, err := Initialize(InitOptions{Context: t.Context(), Force: true})
	if err != nil || !rotated.RuntimeSyncPending || rotated.MCPToken == "" || rotated.MCPToken == initial.MCPToken {
		t.Fatalf("committed credential was not returned with pending runtime sync: %#v, %v", rotated, err)
	}
	stored, err := auth.LoadToken(root, "mcp")
	if err != nil || stored != rotated.MCPToken {
		t.Fatalf("force init lost committed credential: %v", err)
	}
	persisted, err := config.Load()
	if err != nil || !auth.VerifyToken(rotated.MCPToken, persisted.HTTP.MCP.Auth.TokenHash) {
		t.Fatalf("committed auth hash does not match returned token: %v", err)
	}
}

func TestConcurrentFreshInitializeCannotReplaceCommittedToken(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	results := make([]InitResult, 2)
	errorsFound := make([]error, 2)
	var start sync.WaitGroup
	start.Add(2)
	var jobs sync.WaitGroup
	jobs.Add(2)
	for i := range results {
		go func(index int) {
			defer jobs.Done()
			start.Done()
			start.Wait()
			results[index], errorsFound[index] = Initialize(InitOptions{})
		}(i)
	}
	jobs.Wait()
	var token string
	var successCount int
	for i, err := range errorsFound {
		if err == nil {
			successCount++
			token = results[i].MCPToken
		} else if !errors.Is(err, ErrConfigurationExists) {
			t.Fatalf("unexpected concurrent initialization error: %v", err)
		}
	}
	if successCount != 1 || token == "" {
		t.Fatalf("expected one successful initialization, got %d", successCount)
	}
	stored, err := auth.LoadToken(root, "mcp")
	if err != nil || stored != token {
		t.Fatalf("committed token was replaced during fresh initialization: %v", err)
	}
	cfg, err := config.Load()
	if err != nil || !auth.VerifyToken(token, cfg.HTTP.MCP.Auth.TokenHash) {
		t.Fatalf("committed token hash disagrees with issued token: %v", err)
	}
}

func TestInitializeTokenWriteFailureDoesNotCommitFreshIdentity(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	foreign := filepath.Join(root, "operator-file.txt")
	if err := os.WriteFile(foreign, []byte("preserve"), 0600); err != nil {
		t.Fatal(err)
	}
	secretDir := filepath.Join(root, "state", "secrets")
	if err := os.MkdirAll(secretDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(secretDir, 0500); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(secretDir, 0700)
	if probe, err := os.CreateTemp(secretDir, "write-check-"); err == nil {
		probe.Close()
		os.Remove(probe.Name())
		t.Skip("filesystem does not enforce the write failure fixture")
	}
	if _, err := Initialize(InitOptions{}); err == nil || !strings.Contains(err.Error(), "store initial authentication tokens") {
		t.Fatalf("initialization did not reach token persistence failure: %v", err)
	}
	for _, name := range []string{"config.json", ".cm-root"} {
		if _, err := os.Lstat(filepath.Join(root, name)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("failed initialization committed %s: %v", name, err)
		}
	}
	if data, err := os.ReadFile(foreign); err != nil || string(data) != "preserve" {
		t.Fatalf("failed initialization altered unrelated file: %q, %v", data, err)
	}
	if err := os.Chmod(secretDir, 0700); err != nil {
		t.Fatal(err)
	}
	initialized, err := Initialize(InitOptions{})
	if err != nil {
		t.Fatalf("retry after recoverable failure: %v", err)
	}
	if token, err := auth.LoadToken(root, "mcp"); err != nil || token != initialized.MCPToken {
		t.Fatalf("initialized auth token not usable: %v", err)
	}
}

func TestRollbackInitialConfigFilesRejectsChangedIdentity(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if err := config.Save(config.Default()); err != nil {
		t.Fatal(err)
	}
	files, err := snapshotInitialConfigFiles(root)
	if err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "config.json")
	if err := os.WriteFile(configPath, []byte(`{"unexpected":"replacement"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := rollbackInitialConfigFiles(files); err == nil {
		t.Fatal("rollback deleted an identity changed since bootstrap")
	}
	if data, err := os.ReadFile(configPath); err != nil || string(data) != `{"unexpected":"replacement"}` {
		t.Fatalf("rollback altered another writer's config: %q, %v", data, err)
	}
	if !configformat.IsManagedRoot(root) {
		t.Fatal("rollback removed marker for changed config")
	}
}

func TestFreshBootstrapRollbackPreservesOrphanedSecretsAndBlocksRetry(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if err := config.Save(config.Default()); err != nil {
		t.Fatal(err)
	}
	files, err := snapshotInitialConfigFiles(root)
	if err != nil {
		t.Fatal(err)
	}
	store := secretstore.New(root)
	if err := store.Put(auth.AdminTokenSecretName, "must-recover"); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(root, "state", "secrets", ".master.key")
	beforeKey, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := rollbackInitialConfigFiles(files); err == nil || !strings.Contains(err.Error(), "secret state remains") {
		t.Fatalf("rollback accepted an orphaned credential: %v", err)
	}
	if !configformat.IsManagedRoot(root) {
		t.Fatal("rollback removed the root identity despite stored secrets")
	}
	if _, err := Initialize(InitOptions{}); err == nil {
		t.Fatal("initialization silently replaced an orphaned secret identity")
	}
	if value, err := store.Get(auth.AdminTokenSecretName); err != nil || value != "must-recover" {
		t.Fatalf("orphaned credential lost after failed retry: %q, %v", value, err)
	}
	if afterKey, err := os.ReadFile(keyPath); err != nil || string(afterKey) != string(beforeKey) {
		t.Fatalf("orphaned master key changed: %v", err)
	}
}

func TestRollbackInitialConfigFilesRemovesOnlyCleanFreshIdentity(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if err := config.Save(config.Default()); err != nil {
		t.Fatal(err)
	}
	files, err := snapshotInitialConfigFiles(root)
	if err != nil {
		t.Fatal(err)
	}
	if err := rollbackInitialConfigFiles(files); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"config.json", ".cm-root"} {
		if _, err := os.Lstat(filepath.Join(root, name)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("clean rollback left %s: %v", name, err)
		}
	}
}

func TestInitializeForceRefusesInconsistentStoredMCPToken(t *testing.T) {
	for _, tc := range []struct {
		name        string
		configured  string
		storedToken string
	}{
		{name: "missing token", configured: "expected-token"},
		{name: "hash mismatch", configured: "expected-token", storedToken: "different-token"},
		{name: "orphaned token", storedToken: "orphaned-token"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv(configformat.EnvConfigDir, root)
			cfg := config.Default()
			if tc.configured != "" {
				cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken(tc.configured)
			}
			if err := config.Save(cfg); err != nil {
				t.Fatal(err)
			}
			if tc.storedToken != "" {
				if err := auth.StoreToken(root, "mcp", tc.storedToken); err != nil {
					t.Fatal(err)
				}
			}
			configPath := filepath.Join(root, "config.json")
			before, err := os.ReadFile(configPath)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := Initialize(InitOptions{Force: true}); !errors.Is(err, ErrConfigReconciliationRequired) {
				t.Fatalf("force accepted inconsistent MCP credential: %v", err)
			}
			after, err := os.ReadFile(configPath)
			if err != nil || string(after) != string(before) {
				t.Fatalf("force changed config on failed token preflight: %v", err)
			}
			stored, err := auth.LoadToken(root, "mcp")
			if tc.storedToken == "" {
				if !errors.Is(err, secretstore.ErrNotFound) {
					t.Fatalf("force created a token despite preflight failure: %v", err)
				}
			} else if err != nil || stored != tc.storedToken {
				t.Fatalf("force changed existing credential: %q, %v", stored, err)
			}
			if !configformat.IsManagedRoot(root) {
				t.Fatal("force removed managed root marker")
			}
		})
	}
}

func TestPurgeStoredSecretsRejectsDamagedManagedRoot(t *testing.T) {
	for _, tc := range []struct {
		name string
		data []byte
	}{
		{"missing config", nil},
		{"malformed config", []byte("{broken")},
		{"duplicate JSON keys", []byte(`{"http":{"mcp":{"port":41001,"port":42001}}}`)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv(configformat.EnvConfigDir, root)
			if err := config.Save(config.Default()); err != nil {
				t.Fatal(err)
			}
			store := secretstore.New(root)
			if err := store.Put(auth.AdminTokenSecretName, "preserve"); err != nil {
				t.Fatal(err)
			}
			keyPath := filepath.Join(root, "state", "secrets", ".master.key")
			beforeKey, err := os.ReadFile(keyPath)
			if err != nil {
				t.Fatal(err)
			}
			configPath := filepath.Join(root, "config.json")
			if tc.data == nil {
				err = os.Remove(configPath)
			} else {
				err = os.WriteFile(configPath, tc.data, 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := PurgeStoredSecretsContext(t.Context(), root); err == nil {
				t.Fatal("purge accepted damaged initialized root")
			}
			if token, err := store.Get(auth.AdminTokenSecretName); err != nil || token != "preserve" {
				t.Fatalf("purge deleted token: %q, %v", token, err)
			}
			if afterKey, err := os.ReadFile(keyPath); err != nil || string(afterKey) != string(beforeKey) {
				t.Fatalf("purge changed master key: %v", err)
			}
			if !configformat.IsManagedRoot(root) {
				t.Fatal("purge altered managed root marker")
			}
		})
	}
}
