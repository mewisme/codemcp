package config

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/secretstore"
	"go.mewis.me/codemcp/internal/tunnel"
)

func TestConfigWriteGuardAllowsFreshRoot(t *testing.T) {
	root := t.TempDir()
	if err := SaveAt(root, Default()); err != nil {
		t.Fatalf("fresh SaveAt: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(root, "config.json")); err != nil {
		t.Fatalf("fresh config missing: %v", err)
	}
	if err := SaveAt(root, Default()); err != nil {
		t.Fatalf("existing config SaveAt: %v", err)
	}
}

func TestConfigGenericSaveCannotEraseMissingRuntimeCredential(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	cfg := Default()
	cfg.Tunnel.APIKey = "runtime-secret"
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	if err := secretstore.New(root).Clear(tunnelRuntimeSecretName); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "config.json")
	tunnelPath := filepath.Join(root, "tunnel.json")
	beforeConfig, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	beforeTunnel, err := os.ReadFile(tunnelPath)
	if err != nil {
		t.Fatal(err)
	}
	runtimeConfig, err := loadRuntimeAt(configPath, tunnelPath)
	if err != nil {
		t.Fatalf("runtime load should retain explicit missing-key recovery: %v", err)
	}
	if runtimeConfig.Tunnel.APIKey != "" {
		t.Fatal("runtime load used missing tunnel credential")
	}
	if err := SaveAt(root, runtimeConfig); err == nil || !strings.Contains(err.Error(), "missing") {
		t.Fatalf("generic settings save accepted missing configured credential: %v", err)
	}
	if after, err := os.ReadFile(configPath); err != nil || string(after) != string(beforeConfig) {
		t.Fatalf("config mutated after rejected save: %v", err)
	}
	if after, err := os.ReadFile(tunnelPath); err != nil || string(after) != string(beforeTunnel) {
		t.Fatalf("tunnel metadata mutated after rejected save: %v", err)
	}
	if _, err := secretstore.New(root).Get(tunnelRuntimeSecretName); !errors.Is(err, secretstore.ErrNotFound) {
		t.Fatalf("missing credential unexpectedly recreated: %v", err)
	}
}

func TestConfigGenericSaveCannotRekeyMissingMasterKey(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	cfg := Default()
	cfg.Tunnel.APIKey = "runtime-secret"
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "config.json")
	before, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(root, "state", "secrets", ".master.key")
	if err := os.Remove(keyPath); err != nil {
		t.Fatal(err)
	}
	if _, err := loadRuntimeAt(configPath, filepath.Join(root, "tunnel.json")); err == nil {
		t.Fatal("runtime ignored lost master key")
	}
	if err := SaveAt(root, cfg); err == nil || !strings.Contains(err.Error(), "master key") {
		t.Fatalf("settings save accepted missing master key: %v", err)
	}
	if after, err := os.ReadFile(configPath); err != nil || string(after) != string(before) {
		t.Fatalf("config mutated after lost master key: %v", err)
	}
	if _, err := os.Lstat(keyPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing master key was silently replaced: %v", err)
	}
}

func TestConfigRootMarkerLossCannotReclaimExistingCredentialState(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	cfg := Default()
	cfg.Tunnel.APIKey = "runtime-secret"
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(root, ".cm-root")
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "config.json")
	before, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, operation := range []func() error{
		func() error { _, err := LoadAt(root); return err },
		func() error { return SaveAt(root, cfg) },
	} {
		if err := operation(); err == nil || !strings.Contains(err.Error(), "root marker") {
			t.Fatalf("accepted credential-owned root with lost marker: %v", err)
		}
		if after, err := os.ReadFile(configPath); err != nil || string(after) != string(before) {
			t.Fatalf("config changed after marker loss: %v", err)
		}
		if _, err := os.Lstat(marker); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("missing marker was silently restored: %v", err)
		}
	}
	if value, err := secretstore.New(root).Get(tunnelRuntimeSecretName); err != nil || value != "runtime-secret" {
		t.Fatalf("credential changed when marker disappeared: %q, %v", value, err)
	}
}

func TestConfigWriteGuardRejectsOrphanedManagedState(t *testing.T) {
	for _, name := range []string{"managed marker", "tunnel metadata", "tunnels directory", "symlink marker"} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			var artifact string
			switch name {
			case "managed marker":
				artifact = filepath.Join(root, ".cm-root")
			case "tunnel metadata":
				artifact = filepath.Join(root, "tunnel.json")
			case "tunnels directory":
				artifact = filepath.Join(root, "tunnels")
			case "symlink marker":
				artifact = filepath.Join(root, ".cm-root")
			}
			var err error
			switch name {
			case "tunnels directory":
				err = os.Mkdir(artifact, 0700)
			case "symlink marker":
				err = os.Symlink(filepath.Join(root, "missing-target"), artifact)
			default:
				err = os.WriteFile(artifact, []byte("existing-state"), 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := SaveAt(root, Default()); err == nil || !strings.Contains(err.Error(), "orphaned configuration") {
				t.Fatalf("SaveAt should reject orphaned %s: %v", name, err)
			}
			if _, err := os.Lstat(filepath.Join(root, "config.json")); !os.IsNotExist(err) {
				t.Fatalf("config unexpectedly written: %v", err)
			}
		})
	}
}

func TestConfigWriteGuardRejectsOrphanedTunnelSecretState(t *testing.T) {
	root := t.TempDir()
	secretPath := filepath.Join(root, "tunnel.json")
	if err := os.MkdirAll(filepath.Join(root, "state", "secrets"), 0700); err != nil {
		t.Fatal(err)
	}
	identity := sha256.Sum256([]byte(filepath.Clean(root)))
	service := "codemcp/" + hex.EncodeToString(identity[:8])
	account := sha256.Sum256([]byte(service + "\x00" + tunnelRuntimeSecretName))
	secretFile := filepath.Join(root, "state", "secrets", hex.EncodeToString(account[:])+".json")
	if err := rejectOrphanedConfigSave(filepath.Join(root, "config.json"), secretPath); err != nil {
		t.Fatalf("empty secret directory should not block first initialization: %v", err)
	}
	if err := os.WriteFile(secretFile, []byte("opaque-state"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := SaveAt(root, Default()); err == nil || !strings.Contains(err.Error(), "orphaned configuration") {
		t.Fatalf("orphaned tunnel secret must block SaveAt: %v", err)
	}
}

func TestConfigWriteGuardAllowsEmptySecretStateOnFirstInit(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "state", "secrets"), 0700); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadAt(root)
	if err != nil {
		t.Fatalf("fresh LoadAt: %v", err)
	}
	if cfg.Agent.DefaultBackend != Default().Agent.DefaultBackend {
		t.Fatalf("unexpected fresh defaults: %#v", cfg.Agent)
	}
	if _, err := os.Lstat(filepath.Join(root, ".cm-root")); !os.IsNotExist(err) {
		t.Fatalf("fresh LoadAt created a marker: %v", err)
	}
	if err := SaveAt(root, cfg); err != nil {
		t.Fatalf("fresh SaveAt with empty secret state: %v", err)
	}
}

func TestConfigWriteGuardRejectsAllOrphanedSecretAndMetadataState(t *testing.T) {
	for _, name := range []string{
		"oauth.json", "upstream.json", "upstreams.json", "workspaces.json",
		"tui-state.json", ".runtime-control.json", "config.yaml", "config.toml",
		"llm/providers.json", "runtime/environment.json", "instructions/global.json",
		"state/instance.json", "state/update.json", "state/secrets/.master.key",
		"state/secrets/opaque-other-domain.json", "state/secrets/legacy.secret",
		"state/secrets/nested/unknown", "state/unknown-metadata.json",
		"telegram-topics.json", "executions.json",
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			artifact := filepath.Join(root, filepath.FromSlash(name))
			if err := os.MkdirAll(filepath.Dir(artifact), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(artifact, []byte("opaque-state"), 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := LoadAt(root); err == nil || !strings.Contains(err.Error(), "orphaned configuration") {
				t.Fatalf("LoadAt accepted orphaned state %s: %v", name, err)
			}
			if err := SaveAt(root, Default()); err == nil || !strings.Contains(err.Error(), "orphaned configuration") {
				t.Fatalf("SaveAt accepted orphaned state %s: %v", name, err)
			}
			if _, err := os.Lstat(filepath.Join(root, "config.json")); !os.IsNotExist(err) {
				t.Fatalf("SaveAt wrote orphaned config: %v", err)
			}
		})
	}
}

func TestConfigWriteGuardRejectsMalformedJSONBeforeMutation(t *testing.T) {
	for _, tc := range []struct {
		name   string
		config string
		tunnel string
		marker string
	}{
		{name: "malformed config", config: "{broken"},
		{name: "multiple config values", config: "{} {}"},
		{name: "null config", config: "null"},
		{name: "array config", config: "[]"},
		{name: "duplicate config fields", config: `{"http":{"mcp":{"port":37421,"port":41001}}}`},
		{name: "malformed nested config", config: `{"http":{"mcp":{"port":"invalid"}}}`},
		{name: "malformed legacy setting", config: `{"server":{"port":"invalid"}}`},
		{name: "conflicting legacy roots", config: `{"http":{},"server":{}}`},
		{name: "unknown legacy setting", config: `{"server":{"unsupported":"value"}}`},
		{name: "malformed legacy notification", config: `{"notifications":{"approval":{"desktop_enabled":"false"}}}`},
		{name: "conflicting legacy explain", config: `{"explain":{"mode":"off"},"approval":{"explain":{"mode":"auto"}}}`},
		{name: "malformed tunnel state", config: "{}", tunnel: "{broken"},
		{name: "multiple tunnel values", config: "{}", tunnel: "{} {}"},
		{name: "null tunnel state", config: "{}", tunnel: "null"},
		{name: "duplicate tunnel fields", config: "{}", tunnel: `{"admin":{"key_configured":false,"key_configured":true}}`},
		{name: "invalid tunnel version", config: "{}", tunnel: `{"version":99}`},
		{name: "invalid tunnel credential marker", config: "{}", tunnel: `{"runtime_key_configured":"true"}`},
		{name: "invalid marker", config: "{}", marker: "other-owner\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			configPath := filepath.Join(root, "config.json")
			if err := os.WriteFile(configPath, []byte(tc.config), 0600); err != nil {
				t.Fatal(err)
			}
			if tc.tunnel != "" {
				if err := os.WriteFile(filepath.Join(root, "tunnel.json"), []byte(tc.tunnel), 0600); err != nil {
					t.Fatal(err)
				}
			}
			markerPath := filepath.Join(root, ".cm-root")
			if tc.marker != "" {
				if err := os.WriteFile(markerPath, []byte(tc.marker), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := LoadAt(root); err == nil {
				t.Fatal("LoadAt accepted malformed state")
			}
			if err := SaveAt(root, Default()); err == nil {
				t.Fatal("SaveAt accepted malformed state")
			}
			if data, err := os.ReadFile(configPath); err != nil || string(data) != tc.config {
				t.Fatalf("config changed after rejected save: %q, %v", data, err)
			}
			if tc.tunnel != "" {
				if data, err := os.ReadFile(filepath.Join(root, "tunnel.json")); err != nil || string(data) != tc.tunnel {
					t.Fatalf("tunnel state changed after rejected save: %q, %v", data, err)
				}
			}
			if tc.marker != "" {
				if data, err := os.ReadFile(markerPath); err != nil || string(data) != tc.marker {
					t.Fatalf("root marker changed after rejected save: %q, %v", data, err)
				}
			} else if _, err := os.Lstat(markerPath); !os.IsNotExist(err) {
				t.Fatalf("SaveAt created root marker before validation: %v", err)
			}
		})
	}
}

func TestConfigWriteGuardRejectsLostConfigAfterInitialization(t *testing.T) {
	root := t.TempDir()
	configPath := filepath.Join(root, "config.json")
	markerPath := filepath.Join(root, ".cm-root")
	if err := SaveAt(root, Default()); err != nil {
		t.Fatal(err)
	}
	marker, err := os.ReadFile(markerPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(configPath); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadAt(root); err == nil || !strings.Contains(err.Error(), "orphaned configuration") {
		t.Fatalf("LoadAt accepted initialized root without config: %v", err)
	}
	if err := SaveAt(root, Default()); err == nil || !strings.Contains(err.Error(), "orphaned configuration") {
		t.Fatalf("SaveAt recreated lost config: %v", err)
	}
	if _, err := os.Lstat(configPath); !os.IsNotExist(err) {
		t.Fatalf("missing config recreated: %v", err)
	}
	if after, err := os.ReadFile(markerPath); err != nil || string(after) != string(marker) {
		t.Fatalf("managed root marker changed: %q, %v", after, err)
	}
}

func TestConfigWriteGuardFailureDoesNotCreateRootMetadata(t *testing.T) {
	root := t.TempDir()
	configPath := filepath.Join(root, "config.json")
	secretPath := filepath.Join(root, "tunnel.json")
	err := saveAtWithSecretSaver(configPath, secretPath, Default(), func(string, tunnel.Config) error {
		return errors.New("injected secret persistence failure")
	})
	if err == nil || !strings.Contains(err.Error(), "injected secret persistence failure") {
		t.Fatalf("save error = %v", err)
	}
	for _, name := range []string{".cm-root", "config.json", "tunnel.json"} {
		if _, err := os.Lstat(filepath.Join(root, name)); !os.IsNotExist(err) {
			t.Fatalf("failed initialization left %s: %v", name, err)
		}
	}
	if err := SaveAt(root, Default()); err != nil {
		t.Fatalf("retry first initialization: %v", err)
	}
}

func TestConfigWriteGuardRejectsSymlinkAndDanglingState(t *testing.T) {
	for _, name := range []string{"config.json", "tunnel.json", ".cm-root", "state", "state/secrets"} {
		for _, dangling := range []bool{false, true} {
			label := name + "/live"
			if dangling {
				label = name + "/dangling"
			}
			t.Run(label, func(t *testing.T) {
				root := t.TempDir()
				if name != "config.json" {
					if err := os.WriteFile(filepath.Join(root, "config.json"), []byte("{}"), 0600); err != nil {
						t.Fatal(err)
					}
				}
				target := filepath.Join(root, "target")
				if !dangling {
					if name == "state" || name == "state/secrets" {
						if err := os.Mkdir(target, 0700); err != nil {
							t.Fatal(err)
						}
					} else if err := os.WriteFile(target, []byte("cm\n"), 0600); err != nil {
						t.Fatal(err)
					}
				}
				link := filepath.Join(root, filepath.FromSlash(name))
				if err := os.MkdirAll(filepath.Dir(link), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(target, link); err != nil {
					t.Skipf("symlink unavailable: %v", err)
				}
				if _, err := LoadAt(root); err == nil {
					t.Fatalf("LoadAt followed symlink %s", name)
				}
				if err := SaveAt(root, Default()); err == nil {
					t.Fatalf("SaveAt followed symlink %s", name)
				}
				if info, err := os.Lstat(link); err != nil || info.Mode()&os.ModeSymlink == 0 {
					t.Fatalf("save replaced symlink %s: %v", name, err)
				}
			})
		}
	}
}

func TestConfigWriteGuardLoadAndSaveHonorIsolatedEnvironmentRoot(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := os.WriteFile(filepath.Join(root, "oauth.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "orphaned configuration") {
		t.Fatalf("Load accepted orphaned environment root: %v", err)
	}
	if err := Save(Default()); err == nil || !strings.Contains(err.Error(), "orphaned configuration") {
		t.Fatalf("Save accepted orphaned environment root: %v", err)
	}
}

func TestConfigWriteGuardRejectsSymlinkRoot(t *testing.T) {
	base := t.TempDir()
	target := filepath.Join(base, "target")
	if err := os.Mkdir(target, 0700); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(base, "root-link")
	if err := os.Symlink(target, root); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if _, err := LoadAt(root); err == nil {
		t.Fatal("LoadAt followed symlink config root")
	}
	if err := SaveAt(root, Default()); err == nil {
		t.Fatal("SaveAt followed symlink config root")
	}
	if _, err := os.Lstat(filepath.Join(target, "config.json")); !os.IsNotExist(err) {
		t.Fatalf("save wrote through symlink root: %v", err)
	}
}
