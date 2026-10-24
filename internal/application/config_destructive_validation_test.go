package application

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/secretstore"
)

func TestDestructiveConfigOperationsRejectUnmanagedRootsWithoutSecretOrBrowserCleanup(t *testing.T) {
	restore := secretstore.UseMemoryForTesting()
	defer restore()

	cases := []struct {
		name    string
		prepare func(*testing.T, string, string) string
	}{
		{
			name: "missing marker",
			prepare: func(t *testing.T, root, _ string) string {
				if err := os.Remove(filepath.Join(root, ".cm-root")); err != nil {
					t.Fatal(err)
				}
				return root
			},
		},
		{
			name: "unmanaged marker",
			prepare: func(t *testing.T, root, _ string) string {
				if err := os.WriteFile(filepath.Join(root, ".cm-root"), []byte("foreign\n"), 0600); err != nil {
					t.Fatal(err)
				}
				return root
			},
		},
		{
			name: "marker symlink",
			prepare: func(t *testing.T, root, _ string) string {
				marker := filepath.Join(root, ".cm-root")
				original := filepath.Join(root, "marker-original")
				if err := os.Rename(marker, original); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(original, marker); err != nil {
					t.Skipf("symlinks unavailable: %v", err)
				}
				return root
			},
		},
		{
			name: "directory symlink",
			prepare: func(t *testing.T, root, base string) string {
				link := filepath.Join(base, "alias")
				if err := os.Symlink(root, link); err != nil {
					t.Skipf("symlinks unavailable: %v", err)
				}
				return link
			},
		},
		{
			name: "ancestor directory symlink",
			prepare: func(t *testing.T, root, base string) string {
				link := filepath.Join(base, "alias")
				if err := os.Symlink(base, link); err != nil {
					t.Skipf("symlinks unavailable: %v", err)
				}
				return filepath.Join(link, filepath.Base(root))
			},
		},
		{
			name: "parent traversal",
			prepare: func(_ *testing.T, root, _ string) string {
				return root + string(filepath.Separator) + ".." + string(filepath.Separator) + filepath.Base(root)
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			base := t.TempDir()
			root := filepath.Join(base, "config")
			if err := configformat.MarkRoot(root); err != nil {
				t.Fatal(err)
			}
			configFile := filepath.Join(root, "config.json")
			if err := os.WriteFile(configFile, []byte("preserve configuration"), 0600); err != nil {
				t.Fatal(err)
			}
			path := tc.prepare(t, root, base)
			store := secretstore.New(path)
			const token = "do-not-delete-credential"
			if err := store.Set(auth.AdminTokenSecretName, token); err != nil {
				t.Fatal(err)
			}
			resolverCalled := false
			resolver := func(context.Context, browser.OwnedProfileOptions) ([]browser.ProfileRef, error) {
				resolverCalled = true
				return nil, nil
			}
			for _, operation := range []struct {
				name string
				run  func() error
			}{
				{"purge secrets", func() error { return PurgeStoredSecretsContext(t.Context(), path) }},
				{"uninitialize", func() error { return uninitializeContext(t.Context(), path, resolver) }},
				{"remove config root", func() error { return RemoveConfigRootContext(t.Context(), path) }},
			} {
				if err := operation.run(); err == nil {
					t.Fatalf("%s unexpectedly accepted %s", operation.name, tc.name)
				}
				value, err := store.Get(auth.AdminTokenSecretName)
				if err != nil || value != token {
					t.Fatalf("%s removed credential: got %q, err=%v", operation.name, value, err)
				}
				if data, err := os.ReadFile(configFile); err != nil || string(data) != "preserve configuration" {
					t.Fatalf("%s changed config file: %q, err=%v", operation.name, data, err)
				}
				if resolverCalled {
					t.Fatalf("%s called browser cleanup before root validation", operation.name)
				}
			}
		})
	}
}

func TestDestructiveConfigOperationsRejectUnsafePaths(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	cwd := t.TempDir()
	t.Chdir(cwd)
	for _, root := range []string{"", ".", "..", home, cwd, filepath.Dir(home)} {
		t.Run(root, func(t *testing.T) {
			for _, run := range []func(string) error{
				PurgeStoredSecrets,
				Uninitialize,
				RemoveConfigRoot,
			} {
				if err := run(root); err == nil {
					t.Fatalf("unsafe root %q accepted", root)
				}
			}
		})
	}
	if _, err := validateManagedConfigRoot(string(filepath.Separator)); err == nil {
		t.Fatal("filesystem root was accepted")
	}
}

func TestPurgeStoredSecretsRejectsUnmarkedDefaultRoot(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	root := configformat.DefaultRootPath()
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	restore := secretstore.UseMemoryForTesting()
	defer restore()
	store := secretstore.New(root)
	if err := store.Set(auth.AdminTokenSecretName, "preserve-default-secret"); err != nil {
		t.Fatal(err)
	}
	if err := PurgeStoredSecrets(root); err == nil {
		t.Fatal("unmarked default root was accepted")
	}
	if value, err := store.Get(auth.AdminTokenSecretName); err != nil || value != "preserve-default-secret" {
		t.Fatalf("unmarked default root credential changed: value=%q err=%v", value, err)
	}
}

func TestDestructiveConfigOperationsRejectMarkedHome(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	if err := configformat.MarkRoot(home); err != nil {
		t.Fatal(err)
	}
	for _, run := range []func(string) error{PurgeStoredSecrets, Uninitialize, RemoveConfigRoot} {
		if err := run(home); err == nil {
			t.Fatal("managed marker allowed deletion of home directory")
		}
	}
	if !configformat.IsManagedRoot(home) {
		t.Fatal("home directory marker was removed")
	}
}

func TestDestructiveConfigOperationsRejectResolvedHomeAncestor(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	if err := os.MkdirAll(home, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(t.TempDir(), "home-link")
	if err := os.Symlink(home, alias); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	t.Setenv("HOME", alias)
	if err := configformat.MarkRoot(root); err != nil {
		t.Fatal(err)
	}
	restore := secretstore.UseMemoryForTesting()
	defer restore()
	store := secretstore.New(root)
	if err := store.Set(auth.AdminTokenSecretName, "preserve"); err != nil {
		t.Fatal(err)
	}
	for _, run := range []func(string) error{PurgeStoredSecrets, Uninitialize, RemoveConfigRoot} {
		if err := run(root); err == nil {
			t.Fatal("resolved home ancestor was accepted")
		}
	}
	if value, err := store.Get(auth.AdminTokenSecretName); err != nil || value != "preserve" {
		t.Fatalf("resolved home ancestor lost credential: value=%q err=%v", value, err)
	}
	if !configformat.IsManagedRoot(root) {
		t.Fatal("resolved home ancestor lost managed marker")
	}
}

func TestDestructiveConfigOperationsRejectMarkedGitWorkspace(t *testing.T) {
	base := t.TempDir()
	workspace := filepath.Join(base, "checkout")
	root := filepath.Join(workspace, "nested", "config")
	if err := os.MkdirAll(filepath.Join(workspace, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := configformat.MarkRoot(root); err != nil {
		t.Fatal(err)
	}
	configFile := filepath.Join(root, "config.json")
	if err := os.WriteFile(configFile, []byte("preserve"), 0600); err != nil {
		t.Fatal(err)
	}
	resolverCalled := false
	resolver := func(context.Context, browser.OwnedProfileOptions) ([]browser.ProfileRef, error) {
		resolverCalled = true
		return nil, nil
	}
	for _, run := range []func() error{
		func() error { return PurgeStoredSecrets(root) },
		func() error { return uninitializeContext(t.Context(), root, resolver) },
		func() error { return RemoveConfigRoot(root) },
	} {
		if err := run(); err == nil {
			t.Fatal("managed marker allowed removal inside Git workspace")
		}
	}
	if resolverCalled {
		t.Fatal("browser cleanup reached unsafe workspace")
	}
	if data, err := os.ReadFile(configFile); err != nil || string(data) != "preserve" {
		t.Fatalf("workspace file changed: %q, err=%v", data, err)
	}
}

func TestDestructiveConfigOperationsRejectSymlinkedManagedEntries(t *testing.T) {
	for _, name := range []string{"state", filepath.Join("state", "secrets"), "tunnels", "config.json"} {
		t.Run(name, func(t *testing.T) {
			base := t.TempDir()
			root := filepath.Join(base, "config")
			if err := configformat.MarkRoot(root); err != nil {
				t.Fatal(err)
			}
			source := filepath.Join(base, "outside")
			if err := os.MkdirAll(source, 0700); err != nil {
				t.Fatal(err)
			}
			outsideFile := filepath.Join(source, "preserve.txt")
			if err := os.WriteFile(outsideFile, []byte("keep"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Dir(filepath.Join(root, name)), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(source, filepath.Join(root, name)); err != nil {
				t.Skipf("symlinks unavailable: %v", err)
			}
			resolverCalled := false
			resolver := func(context.Context, browser.OwnedProfileOptions) ([]browser.ProfileRef, error) {
				resolverCalled = true
				return nil, nil
			}
			for _, run := range []func() error{
				func() error { return PurgeStoredSecrets(root) },
				func() error { return uninitializeContext(t.Context(), root, resolver) },
				func() error { return RemoveConfigRoot(root) },
			} {
				if err := run(); err == nil {
					t.Fatal("symlinked managed entry was accepted")
				}
			}
			if resolverCalled {
				t.Fatal("browser cleanup reached unsafe root")
			}
			if data, err := os.ReadFile(outsideFile); err != nil || string(data) != "keep" {
				t.Fatalf("external file changed: %q, err=%v", data, err)
			}
			if !configformat.IsManagedRoot(root) {
				t.Fatal("unsafe root marker was removed")
			}
		})
	}
}

func TestUninitializePreservesSecretsWhenBrowserDiscoveryFails(t *testing.T) {
	root := filepath.Join(t.TempDir(), "config")
	if err := config.SaveAt(root, config.Default()); err != nil {
		t.Fatal(err)
	}
	restore := secretstore.UseMemoryForTesting()
	defer restore()
	store := secretstore.New(root)
	if err := store.Set(auth.AdminTokenSecretName, "keep-credential"); err != nil {
		t.Fatal(err)
	}
	blocked := errors.New("browser discovery blocked")
	resolver := func(context.Context, browser.OwnedProfileOptions) ([]browser.ProfileRef, error) {
		return nil, blocked
	}
	if err := uninitializeContext(t.Context(), root, resolver); !errors.Is(err, blocked) {
		t.Fatalf("uninitialize error = %v, want %v", err, blocked)
	}
	if value, err := store.Get(auth.AdminTokenSecretName); err != nil || value != "keep-credential" {
		t.Fatalf("browser discovery error removed credential: %q, err=%v", value, err)
	}
	if !configformat.IsManagedRoot(root) {
		t.Fatal("browser discovery error removed config root marker")
	}
}

func TestDestructiveConfigOperationsRejectCorruptInitializedRoot(t *testing.T) {
	for _, tc := range []struct {
		name    string
		corrupt func(*testing.T, string)
	}{
		{"missing config", func(t *testing.T, root string) {
			if err := os.Remove(filepath.Join(root, "config.json")); err != nil {
				t.Fatal(err)
			}
		}},
		{"malformed config", func(t *testing.T, root string) {
			if err := os.WriteFile(filepath.Join(root, "config.json"), []byte("{broken"), 0600); err != nil {
				t.Fatal(err)
			}
		}},
		{"duplicate fields", func(t *testing.T, root string) {
			if err := os.WriteFile(filepath.Join(root, "config.json"), []byte(`{"http":{"mcp":{"port":41001,"port":42001}}}`), 0600); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "config")
			t.Setenv("CM_CONFIG_DIR", root)
			if err := config.SaveAt(root, config.Default()); err != nil {
				t.Fatal(err)
			}
			store := secretstore.New(root)
			if err := store.Put(auth.AdminTokenSecretName, "preserve"); err != nil {
				t.Fatal(err)
			}
			keyPath := filepath.Join(root, "state", "secrets", ".master.key")
			keyBefore, err := os.ReadFile(keyPath)
			if err != nil {
				t.Fatal(err)
			}
			tc.corrupt(t, root)
			configPath := filepath.Join(root, "config.json")
			beforeConfig, configErr := os.ReadFile(configPath)
			if configErr != nil && !errors.Is(configErr, os.ErrNotExist) {
				t.Fatal(configErr)
			}
			resolverCalled := false
			resolver := func(context.Context, browser.OwnedProfileOptions) ([]browser.ProfileRef, error) {
				resolverCalled = true
				return nil, nil
			}
			for _, run := range []func() error{
				func() error { return uninitializeContext(t.Context(), root, resolver) },
				func() error { return RemoveConfigRootContext(t.Context(), root) },
			} {
				if err := run(); err == nil {
					t.Fatal("destructive operation accepted corrupt initialized root")
				}
				if resolverCalled {
					t.Fatal("browser profile resolver ran before integrity preflight")
				}
				if !configformat.IsManagedRoot(root) {
					t.Fatal("managed root marker was deleted")
				}
				if value, err := store.Get(auth.AdminTokenSecretName); err != nil || value != "preserve" {
					t.Fatalf("stored secret changed: %q %v", value, err)
				}
				if after, err := os.ReadFile(keyPath); err != nil || string(after) != string(keyBefore) {
					t.Fatalf("master key changed: %v", err)
				}
				afterConfig, afterErr := os.ReadFile(configPath)
				if (configErr == nil) != (afterErr == nil) ||
					(configErr != nil && !errors.Is(afterErr, os.ErrNotExist)) || string(afterConfig) != string(beforeConfig) {
					t.Fatalf("config was unexpectedly changed: %v -> %v", configErr, afterErr)
				}
			}
		})
	}
}

func TestSecretEnvelopeMigrationRejectsDamagedRootBeforeTouchingLegacyFiles(t *testing.T) {
	for _, broken := range []string{"missing", "malformed"} {
		t.Run(broken, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "config")
			t.Setenv(configformat.EnvConfigDir, root)
			if err := config.SaveAt(root, config.Default()); err != nil {
				t.Fatal(err)
			}
			legacy := filepath.Join(root, "state", "secrets", "original.secret")
			if err := os.MkdirAll(filepath.Dir(legacy), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(legacy, []byte("unchanged-ciphertext"), 0600); err != nil {
				t.Fatal(err)
			}
			configPath := filepath.Join(root, "config.json")
			if broken == "missing" {
				if err := os.Remove(configPath); err != nil {
					t.Fatal(err)
				}
			} else if err := os.WriteFile(configPath, []byte("{broken"), 0600); err != nil {
				t.Fatal(err)
			}
			if count, err := MigrateSecretEnvelopesContext(t.Context()); err == nil || count != 0 {
				t.Fatalf("corrupt initialized root accepted legacy migration: count=%d err=%v", count, err)
			}
			if contents, err := os.ReadFile(legacy); err != nil || string(contents) != "unchanged-ciphertext" {
				t.Fatalf("migration changed legacy file: %v", err)
			}
			if _, err := os.Lstat(filepath.Join(root, "state", "secrets", ".master.key")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("migration generated a key in corrupt root: %v", err)
			}
		})
	}
}

func TestUninitializeValidatesSecretInventoryBeforeBrowserDiscovery(t *testing.T) {
	for _, stateFile := range []string{"oauth.json", "upstreams.json"} {
		t.Run(stateFile, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "config")
			t.Setenv(configformat.EnvConfigDir, root)
			if err := config.SaveAt(root, config.Default()); err != nil {
				t.Fatal(err)
			}
			if err := auth.StoreToken(root, "mcp", "preserve-mcp-token"); err != nil {
				t.Fatal(err)
			}
			profilePath := filepath.Join(root, "browser", "chatgpt")
			if err := os.MkdirAll(profilePath, 0700); err != nil {
				t.Fatal(err)
			}
			profileSentinel := filepath.Join(profilePath, "preserve.txt")
			if err := os.WriteFile(profileSentinel, []byte("browser-data"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(root, stateFile), []byte("{malformed"), 0600); err != nil {
				t.Fatal(err)
			}
			resolverCalled := false
			resolver := func(context.Context, browser.OwnedProfileOptions) ([]browser.ProfileRef, error) {
				resolverCalled = true
				return nil, nil
			}
			if err := uninitializeContext(t.Context(), root, resolver); err == nil {
				t.Fatal("uninitialize accepted invalid credential metadata")
			}
			if resolverCalled {
				t.Fatal("browser discovery ran before secret inventory validation")
			}
			if data, err := os.ReadFile(profileSentinel); err != nil || string(data) != "browser-data" {
				t.Fatalf("browser data changed before secret inventory validation: %q, %v", data, err)
			}
			if token, err := auth.LoadToken(root, "mcp"); err != nil || token != "preserve-mcp-token" {
				t.Fatalf("secret changed before validation: %q, %v", token, err)
			}
			if !configformat.IsManagedRoot(root) {
				t.Fatal("uninitialize removed root marker before secret validation")
			}
		})
	}
}

func TestUninitializeRevalidatesSecretInventoryAfterBrowserDiscovery(t *testing.T) {
	root := filepath.Join(t.TempDir(), "config")
	t.Setenv(configformat.EnvConfigDir, root)
	if err := config.SaveAt(root, config.Default()); err != nil {
		t.Fatal(err)
	}
	profile := browser.ProfileRef{
		HostPlatform: "linux", Transport: browser.TransportNative,
		Path: filepath.Join(root, "browser", "chatgpt"), LocalPath: filepath.Join(root, "browser", "chatgpt"),
		LockPath: filepath.Join(root, "browser", "chatgpt.lock"),
	}
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(profile.LocalPath, "preserve.txt")
	if err := os.WriteFile(sentinel, []byte("browser-data"), 0600); err != nil {
		t.Fatal(err)
	}
	resolver := func(context.Context, browser.OwnedProfileOptions) ([]browser.ProfileRef, error) {
		if err := os.WriteFile(filepath.Join(root, "oauth.json"), []byte("{malformed"), 0600); err != nil {
			return nil, err
		}
		return []browser.ProfileRef{profile}, nil
	}
	if err := uninitializeContext(t.Context(), root, resolver); err == nil {
		t.Fatal("uninitialize removed browser despite metadata becoming invalid after discovery")
	}
	if data, err := os.ReadFile(sentinel); err != nil || string(data) != "browser-data" {
		t.Fatalf("browser data changed after failed second preflight: %q, %v", data, err)
	}
	if !configformat.IsManagedRoot(root) {
		t.Fatal("uninitialize removed root marker after failed second preflight")
	}
}

func TestUninitializeRejectsCorruptedLegacyAdminCredentialBeforeBrowserCleanup(t *testing.T) {
	root := filepath.Join(t.TempDir(), "config")
	t.Setenv(configformat.EnvConfigDir, root)
	if err := config.SaveAt(root, config.Default()); err != nil {
		t.Fatal(err)
	}
	if err := secretstore.New(root).Put(auth.AdminTokenSecretName, "preserve-legacy-token"); err != nil {
		t.Fatal(err)
	}
	secretDir := filepath.Join(root, "state", "secrets")
	entries, err := os.ReadDir(secretDir)
	if err != nil {
		t.Fatal(err)
	}
	var corruptedPath string
	for _, entry := range entries {
		if filepath.Ext(entry.Name()) == ".json" {
			corruptedPath = filepath.Join(secretDir, entry.Name())
			if err := os.WriteFile(corruptedPath, []byte("{broken-envelope"), 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	if corruptedPath == "" {
		t.Fatal("legacy credential fixture did not create an envelope")
	}
	resolverCalled := false
	resolver := func(context.Context, browser.OwnedProfileOptions) ([]browser.ProfileRef, error) {
		resolverCalled = true
		return nil, nil
	}
	if err := uninitializeContext(t.Context(), root, resolver); err == nil {
		t.Fatal("uninitialize accepted corrupted legacy Admin credential")
	}
	if resolverCalled || !configformat.IsManagedRoot(root) {
		t.Fatal("uninitialize advanced destructive cleanup before legacy credential validation")
	}
	if data, err := os.ReadFile(corruptedPath); err != nil || string(data) != "{broken-envelope" {
		t.Fatalf("credential state changed after rejected uninitialize: %q, %v", data, err)
	}
}
