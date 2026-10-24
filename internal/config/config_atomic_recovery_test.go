package config

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/secretstore"
	"go.mewis.me/codemcp/internal/tunnel"
)

func TestConfigSaveRestoresTunnelCredentialsAndMetadataAfterFailure(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	for _, failure := range []string{"secret saver", "root marker"} {
		t.Run(failure, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("CM_CONFIG_DIR", root)
			cfg := Default()
			cfg.Tunnel.APIKey = "original-runtime"
			cfg.Tunnel.Admin.Key = "original-admin"
			if err := SaveAt(root, cfg); err != nil {
				t.Fatal(err)
			}
			configPath := filepath.Join(root, "config.json")
			secretPath := filepath.Join(root, "tunnel.json")
			originalConfig, err := os.ReadFile(configPath)
			if err != nil {
				t.Fatal(err)
			}
			originalMetadata, err := os.ReadFile(secretPath)
			if err != nil {
				t.Fatal(err)
			}
			cfg.Tunnel.APIKey = "replacement-runtime"
			cfg.Tunnel.Admin.Key = "replacement-admin"
			err = saveAtWithSecretSaver(configPath, secretPath, cfg, func(path string, _ tunnel.Config) error {
				if err := os.WriteFile(path, []byte(`{"version":1,"runtime_key_configured":true,"admin":{"key_configured":true}}`), 0600); err != nil {
					return err
				}
				if err := secretstore.New(root).ApplyMutations([]secretstore.Mutation{
					{Name: tunnelRuntimeSecretName, Operation: secretstore.MutationSet, Value: cfg.Tunnel.APIKey},
					{Name: tunnelAdminSecretName, Operation: secretstore.MutationSet, Value: cfg.Tunnel.Admin.Key},
				}); err != nil {
					return err
				}
				if failure == "secret saver" {
					return errors.New("injected credential save failure")
				}
				marker := filepath.Join(root, ".cm-root")
				if err := os.Remove(marker); err != nil {
					return err
				}
				return os.Symlink(filepath.Join(root, "untrusted-marker"), marker)
			})
			if err == nil {
				t.Fatal("expected injected failure")
			}
			for _, file := range []struct {
				path string
				want []byte
			}{
				{configPath, originalConfig}, {secretPath, originalMetadata},
			} {
				got, readErr := os.ReadFile(file.path)
				if readErr != nil || !bytes.Equal(got, file.want) {
					t.Fatalf("incomplete rollback for %s: %v", file.path, readErr)
				}
			}
			for _, item := range []struct{ name, want string }{
				{tunnelRuntimeSecretName, "original-runtime"},
				{tunnelAdminSecretName, "original-admin"},
			} {
				if got, getErr := secretstore.New(root).Get(item.name); getErr != nil || got != item.want {
					t.Fatalf("credential rollback for %s: %v", item.name, getErr)
				}
			}
		})
	}
}

func TestTunnelMetadataResetWithStoredCredentialsIsRejected(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	for _, key := range []string{"runtime", "admin"} {
		for _, metadata := range []string{`{"version":1}`, `{"version":1,"runtime_key_configured":false,"admin":{"key_configured":false}}`, `{"version":1,"api_key":"unrelated-legacy-value"}`} {
			t.Run(key+"/"+metadata, func(t *testing.T) {
				root := t.TempDir()
				t.Setenv("CM_CONFIG_DIR", root)
				cfg := Default()
				if key == "runtime" {
					cfg.Tunnel.APIKey = "persisted-runtime"
				} else {
					cfg.Tunnel.Admin.Key = "persisted-admin"
				}
				if err := SaveAt(root, cfg); err != nil {
					t.Fatal(err)
				}
				secretPath := filepath.Join(root, "tunnel.json")
				if err := os.WriteFile(secretPath, []byte(metadata), 0600); err != nil {
					t.Fatal(err)
				}
				for _, operation := range []func() error{
					func() error { _, err := LoadAt(root); return err },
					func() error { return SaveAt(root, cfg) },
				} {
					if err := operation(); err == nil || !strings.Contains(err.Error(), "metadata is reset") {
						t.Fatalf("accepted reset tunnel metadata: %v", err)
					}
				}
				if got, err := os.ReadFile(secretPath); err != nil || string(got) != metadata {
					t.Fatalf("reset metadata overwritten: %v", err)
				}
			})
		}
	}
}

func TestTunnelMetadataGuardAllowsUnrelatedSecretsAndLegacyRuntimeFallback(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	for _, legacy := range []bool{false, true} {
		t.Run(map[bool]string{false: "unrelated", true: "matching legacy"}[legacy], func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("CM_CONFIG_DIR", root)
			if err := SaveAt(root, Default()); err != nil {
				t.Fatal(err)
			}
			metadata := `{"version":1}`
			name := secretstore.AccountName(secretstore.DomainTelegram, "unrelated")
			if legacy {
				metadata = `{"version":1,"api_key":"legacy-runtime"}`
				name = tunnelRuntimeSecretName
			}
			if err := os.WriteFile(filepath.Join(root, "tunnel.json"), []byte(metadata), 0600); err != nil {
				t.Fatal(err)
			}
			if value := map[bool]string{false: "unrelated-secret", true: "legacy-runtime"}[legacy]; value != "" {
				if err := secretstore.New(root).Put(name, value); err != nil {
					t.Fatal(err)
				}
			}
			cfg, err := LoadAt(root)
			if err != nil {
				t.Fatalf("rejected legitimate fallback: %v", err)
			}
			if legacy && cfg.Tunnel.APIKey != "legacy-runtime" {
				t.Fatalf("legacy runtime key was not migrated: %q", cfg.Tunnel.APIKey)
			}
		})
	}
}

func TestConfigRollbackPreservesConcurrentUnknownAdminMetadata(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := SaveAt(root, Default()); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "config.json")
	secretPath := filepath.Join(root, "tunnel.json")
	if err := os.WriteFile(secretPath, []byte(`{"version":1,"admin":{"key_configured":false}}`), 0600); err != nil {
		t.Fatal(err)
	}
	concurrent := []byte(`{"version":1,"admin":{"key_configured":false,"extension":"other writer"}}`)
	err := saveAtWithSecretSaver(configPath, secretPath, Default(), func(string, tunnel.Config) error {
		if err := os.WriteFile(secretPath, concurrent, 0600); err != nil {
			return err
		}
		return errors.New("injected failure after independent metadata write")
	})
	if err == nil || !strings.Contains(err.Error(), "refuse tunnel rollback") {
		t.Fatalf("concurrent admin metadata was not protected: %v", err)
	}
	if got, err := os.ReadFile(secretPath); err != nil || !bytes.Equal(got, concurrent) {
		t.Fatalf("concurrent metadata was overwritten: %v", err)
	}
	if _, err := LoadAt(root); err == nil || !strings.Contains(err.Error(), "explicit root recovery required") {
		t.Fatalf("incomplete metadata rollback was not fenced: %v", err)
	}
}

func TestConfigSaveRejectsConcurrentCredentialChangeDuringRollback(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	cfg := Default()
	cfg.Tunnel.APIKey = "original"
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	cfg.Tunnel.APIKey = "proposed"
	configPath := filepath.Join(root, "config.json")
	secretPath := filepath.Join(root, "tunnel.json")
	err := saveAtWithSecretSaver(configPath, secretPath, cfg, func(string, tunnel.Config) error {
		if err := secretstore.New(root).Put(tunnelRuntimeSecretName, "independent-writer"); err != nil {
			return err
		}
		return errors.New("injected failure after concurrent credential change")
	})
	if err == nil || !strings.Contains(err.Error(), "refuse credential rollback") {
		t.Fatalf("concurrent credential overwrite was not rejected: %v", err)
	}
	if strings.Contains(err.Error(), "independent-writer") || strings.Contains(err.Error(), "proposed") || strings.Contains(err.Error(), "original") {
		t.Fatal("credential rollback error leaked a secret value")
	}
	if got, err := secretstore.New(root).Get(tunnelRuntimeSecretName); err != nil || got != "independent-writer" {
		t.Fatalf("concurrent credential was overwritten: %v", err)
	}
	if _, err := LoadAt(root); err == nil || !strings.Contains(err.Error(), "explicit root recovery required") {
		t.Fatalf("incomplete rollback allowed subsequent load: %v", err)
	}
	if err := SaveAt(root, cfg); err == nil || !strings.Contains(err.Error(), "explicit root recovery required") {
		t.Fatalf("incomplete rollback allowed subsequent save: %v", err)
	}
}

func TestConfigRollbackPreservesConcurrentKnownTunnelMetadata(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	initial := Default()
	if err := SaveAt(root, initial); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "config.json")
	secretPath := filepath.Join(root, "tunnel.json")
	previousConfig, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	proposed := initial
	proposed.Telemetry.Enabled = !initial.Telemetry.Enabled
	concurrent := []byte(`{"version":1,"admin":{"organization_id":"other-writer","key_configured":false}}`)
	writeStarted := make(chan struct{})
	writeDone := make(chan error, 1)
	go func() {
		<-writeStarted
		writeDone <- os.WriteFile(secretPath, concurrent, 0600)
	}()
	err = saveAtWithSecretSaver(configPath, secretPath, proposed, func(string, tunnel.Config) error {
		close(writeStarted)
		if err := <-writeDone; err != nil {
			return err
		}
		return errors.New("injected failed save")
	})
	if err == nil || !strings.Contains(err.Error(), "refuse tunnel rollback") {
		t.Fatalf("concurrent known metadata accepted for rollback: %v", err)
	}
	if got, err := os.ReadFile(secretPath); err != nil || !bytes.Equal(got, concurrent) {
		t.Fatalf("concurrent known metadata overwritten: %v", err)
	}
	if got, err := os.ReadFile(configPath); err != nil || bytes.Equal(got, previousConfig) {
		t.Fatalf("config rolled back despite divergent tunnel metadata: %v", err)
	}
	if _, err := LoadAt(root); err == nil || !strings.Contains(err.Error(), "explicit root recovery required") {
		t.Fatalf("unreconciled tunnel metadata was not fenced: %v", err)
	}
}

func TestConfigRollbackRejectsKnownMetadataMutationAfterFailedWrite(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := SaveAt(root, Default()); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "config.json")
	secretPath := filepath.Join(root, "tunnel.json")
	previousConfig, err := snapshotFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	previousTunnel, err := snapshotFile(secretPath)
	if err != nil {
		t.Fatal(err)
	}
	credentials, err := snapshotTunnelCredentials(root)
	if err != nil {
		t.Fatal(err)
	}
	proposedConfig := []byte(`{"http":{"mcp":{"port":42001}}}`)
	if err := os.WriteFile(configPath, proposedConfig, 0600); err != nil {
		t.Fatal(err)
	}
	proposedTunnel := []byte(`{"version":1,"admin":{"enabled":false}}`)
	if err := os.WriteFile(secretPath, proposedTunnel, 0600); err != nil {
		t.Fatal(err)
	}
	expectedTunnel, err := snapshotFile(secretPath)
	if err != nil {
		t.Fatal(err)
	}
	concurrent := []byte(`{"version":1,"admin":{"enabled":true}}`)
	if err := os.WriteFile(secretPath, concurrent, 0600); err != nil {
		t.Fatal(err)
	}
	err = rollbackConfigSave(configPath, secretPath, previousConfig, previousTunnel, expectedTunnel, nil, credentials, Default().Tunnel, proposedConfig)
	if err == nil || !strings.Contains(err.Error(), "refuse tunnel rollback") {
		t.Fatalf("missed known metadata mutation after failed write: %v", err)
	}
	for _, item := range []struct {
		path string
		want []byte
	}{
		{configPath, proposedConfig},
		{secretPath, concurrent},
	} {
		if got, readErr := os.ReadFile(item.path); readErr != nil || !bytes.Equal(got, item.want) {
			t.Fatalf("overwrote concurrent state at %s: %v", item.path, readErr)
		}
	}
	if err := SaveAt(root, Default()); err == nil || !strings.Contains(err.Error(), "explicit root recovery required") {
		t.Fatalf("failed reconciliation did not block a subsequent save: %v", err)
	}
}

func TestTunnelRollbackRejectsUnexpectedKnownFieldValues(t *testing.T) {
	base := fileSnapshot{exists: true, data: []byte(`{"version":1,"runtime_key_configured":false,"admin":{"key_configured":false,"enabled":true}}`)}
	for _, tc := range []struct{ name, state string }{
		{"version", `{"version":2,"runtime_key_configured":false,"admin":{"key_configured":false,"enabled":true}}`},
		{"runtime key", `{"version":1,"runtime_key_configured":true,"admin":{"key_configured":false,"enabled":true}}`},
		{"runtime plaintext", `{"version":1,"runtime_key_configured":false,"api_key":"independent-secret","admin":{"key_configured":false,"enabled":true}}`},
		{"admin key", `{"version":1,"runtime_key_configured":false,"admin":{"key_configured":true,"enabled":true}}`},
		{"admin enabled", `{"version":1,"runtime_key_configured":false,"admin":{"key_configured":false,"enabled":false}}`},
		{"admin organization", `{"version":1,"runtime_key_configured":false,"admin":{"key_configured":false,"enabled":true,"organization_id":"other-writer"}}`},
		{"admin verification", `{"version":1,"runtime_key_configured":false,"admin":{"key_configured":false,"enabled":true,"verified":true}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tunnelRollbackMatchesProposal(base, fileSnapshot{exists: true, data: []byte(tc.state)}, nil, Default().Tunnel) {
				t.Fatal("accepted an unproposed known-field mutation")
			}
		})
	}
}
