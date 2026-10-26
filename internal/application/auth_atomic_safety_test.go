package application

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/secretstore"
)

func isolatedAuthRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if err := configformat.SetRootPath(""); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	return root
}

func TestRotateAuthTokenFailsClosedOnMissingOrCorruptRoot(t *testing.T) {
	for _, fixture := range []string{"uninitialized", "missing_config", "corrupt_config", "missing_credential", "orphaned_credential", "mismatched_credential"} {
		t.Run(fixture, func(t *testing.T) {
			root := isolatedAuthRoot(t)
			if fixture != "uninitialized" {
				cfg := config.Default()
				if fixture != "orphaned_credential" {
					cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("original")
				}
				if err := config.Save(cfg); err != nil {
					t.Fatal(err)
				}
				switch fixture {
				case "missing_config":
					if err := os.Remove(filepath.Join(root, "config.json")); err != nil {
						t.Fatal(err)
					}
				case "corrupt_config":
					if err := os.WriteFile(filepath.Join(root, "config.json"), []byte("{malformed"), 0600); err != nil {
						t.Fatal(err)
					}
				case "orphaned_credential", "mismatched_credential":
					if err := auth.StoreToken(root, "mcp", "wrong"); err != nil {
						t.Fatal(err)
					}
				}
			}
			before, loadErr := auth.LoadToken(root, "mcp")
			if loadErr != nil && !errors.Is(loadErr, secretstore.ErrNotFound) {
				t.Fatal(loadErr)
			}
			if token, _, err := RotateAuthToken(t.Context(), "mcp"); err == nil || token != "" {
				t.Fatalf("rotation on %s returned token=%q err=%v", fixture, token, err)
			}
			after, err := auth.LoadToken(root, "mcp")
			if errors.Is(loadErr, secretstore.ErrNotFound) {
				if !errors.Is(err, secretstore.ErrNotFound) {
					t.Fatalf("rotation regenerated missing credential: %q err=%v", after, err)
				}
			} else if err != nil || after != before {
				t.Fatalf("rotation overwrote existing credential: %q err=%v", after, err)
			}
			if fixture == "uninitialized" {
				if _, err := os.Stat(filepath.Join(root, "config.json")); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("uninitialized root mutated: %v", err)
				}
			}
		})
	}
}

func TestRecoverAuthTokenRepairsInconsistentCredential(t *testing.T) {
	for _, fixture := range []string{"missing", "mismatched", "orphaned", "matching"} {
		t.Run(fixture, func(t *testing.T) {
			root := isolatedAuthRoot(t)
			cfg := config.Default()
			cfg.HTTP.MCP.Port = 41023
			cfg.Integrations.Cloudflare.Quick.Enabled = true
			cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("original")
			cfg.Integrations.Cloudflare.Auth.TokenHash = auth.HashToken("cloudflare-original")
			if fixture == "orphaned" {
				cfg.Integrations.Cloudflare.Quick.Enabled = false
				cfg.HTTP.MCP.Auth.TokenHash = ""
			}
			if err := config.Save(cfg); err != nil {
				t.Fatal(err)
			}
			if cfg.Integrations.Cloudflare.Quick.Enabled {
				if err := auth.StoreToken(root, "cloudflare", "cloudflare-original"); err != nil {
					t.Fatal(err)
				}
			}
			if fixture != "missing" {
				old := "wrong"
				if fixture == "matching" {
					old = "original"
				}
				if err := auth.StoreToken(root, "mcp", old); err != nil {
					t.Fatal(err)
				}
			}
			if fixture != "matching" {
				if token, _, err := RotateAuthToken(t.Context(), "mcp"); err == nil || token != "" {
					t.Fatal("normal rotation bypassed recovery guard")
				}
			}
			token, status, err := RecoverAuthToken(t.Context(), "mcp")
			if err != nil {
				t.Fatal(err)
			}
			if token == "" || !status.MCPEnabled || !status.MCPConfigured {
				t.Fatal("explicit recovery did not generate an enabled MCP credential")
			}
			stored, err := auth.LoadToken(root, "mcp")
			if err != nil || stored != token {
				t.Fatal("recovered token was not persisted")
			}
			persisted, err := config.Load()
			if err != nil || !auth.VerifyToken(stored, persisted.HTTP.MCP.Auth.TokenHash) || persisted.HTTP.MCP.Port != cfg.HTTP.MCP.Port || persisted.Integrations.Cloudflare != cfg.Integrations.Cloudflare {
				t.Fatal("recovery did not preserve non-credential configuration and hash")
			}
		})
	}
}

func TestRecoverAuthTokenRefusesMissingOrCorruptConfig(t *testing.T) {
	for _, fixture := range []string{"missing", "corrupt"} {
		t.Run(fixture, func(t *testing.T) {
			root := isolatedAuthRoot(t)
			if fixture == "corrupt" {
				if err := os.WriteFile(filepath.Join(root, "config.json"), []byte("{"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if token, _, err := RecoverAuthToken(t.Context(), "mcp"); err == nil || token != "" {
				t.Fatal("recovery accepted missing or corrupt config")
			}
			if _, err := auth.LoadToken(root, "mcp"); !errors.Is(err, secretstore.ErrNotFound) {
				t.Fatalf("unsafe recovery mutated secret: %v", err)
			}
		})
	}
}

func TestRecoverAuthTokenFailedPersistencePreservesPriorState(t *testing.T) {
	for _, committed := range []bool{false, true} {
		name := "before_commit"
		if committed {
			name = "after_commit"
		}
		t.Run(name, func(t *testing.T) {
			root := isolatedAuthRoot(t)
			cfg := config.Default()
			cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("old-config-token")
			if err := config.Save(cfg); err != nil {
				t.Fatal(err)
			}
			if err := auth.StoreToken(root, "mcp", "old-stored-token"); err != nil {
				t.Fatal(err)
			}
			token, status, err := rotateAuthToken(t.Context(), "mcp", true, func(next config.Config) error {
				if committed {
					if err := config.Save(next); err != nil {
						return err
					}
				}
				return errors.New("injected write failure")
			})
			if committed {
				if err != nil || token == "" || !status.RuntimeSyncPending {
					t.Fatal("recovery lost committed token after ambiguous persistence")
				}
			} else if token != "" || !errors.Is(err, ErrConfigReconciliationRequired) {
				t.Fatal("recovery reported token success before config commit")
			}
			stored, err := auth.LoadToken(root, "mcp")
			if err != nil {
				t.Fatal(err)
			}
			persisted, err := config.Load()
			if err != nil {
				t.Fatal(err)
			}
			if committed {
				if stored != token || !auth.VerifyToken(stored, persisted.HTTP.MCP.Auth.TokenHash) {
					t.Fatal("committed recovery left an inconsistent identity")
				}
			} else if stored != "old-stored-token" || persisted.HTTP.MCP.Auth.TokenHash != cfg.HTTP.MCP.Auth.TokenHash {
				t.Fatal("uncommitted recovery did not restore old snapshot")
			}
		})
	}
}

func TestCloudflareIngressAuthenticationIsIndependentOfLoopback(t *testing.T) {
	for _, mode := range []string{"quick", "managed"} {
		t.Run(mode, func(t *testing.T) {
			root := isolatedAuthRoot(t)
			cfg := config.Default()
			cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("existing")
			cfg.Integrations.Cloudflare.Auth.TokenHash = auth.HashToken("cf-existing")
			if mode == "quick" {
				cfg.Integrations.Cloudflare.Quick.Enabled = true
			} else {
				cfg.Integrations.Cloudflare.Managed.Enabled = true
			}
			if err := config.Save(cfg); err != nil {
				t.Fatal(err)
			}
			if err := auth.StoreToken(root, "cloudflare", "cf-existing"); err != nil {
				t.Fatal(err)
			}
			if status, err := SetAuthEnabled(t.Context(), "mcp", false); err != nil || status.MCPEnabled || !status.CloudflareEnabled {
				t.Fatalf("loopback auth was not independent: status=%#v err=%v", status, err)
			}
			if _, err := SetAuthEnabled(t.Context(), "cloudflare", false); err == nil || !strings.Contains(err.Error(), "integrations.cloudflare.auth.enabled") {
				t.Fatalf("public Cloudflare ingress accepted disabled auth: %v", err)
			}
			persisted, err := config.Load()
			if err != nil || !persisted.Integrations.Cloudflare.Auth.Enabled || persisted.HTTP.MCP.Auth.Enabled {
				t.Fatalf("unexpected independent persisted auth state: %#v %v", persisted.Integrations.Cloudflare.Auth, err)
			}
			stored, err := auth.LoadToken(root, "mcp")
			if !errors.Is(err, secretstore.ErrNotFound) || stored != "" {
				t.Fatalf("disable unexpectedly modified secret: %v", err)
			}
			cfStored, err := auth.LoadToken(root, "cloudflare")
			if err != nil || cfStored != "cf-existing" {
				t.Fatalf("loopback disable unexpectedly touched Cloudflare credential: %v", err)
			}
		})
	}
}

func TestSetAuthEnabledDoesNotInitializeMissingRoot(t *testing.T) {
	root := isolatedAuthRoot(t)
	for _, enabled := range []bool{false, true} {
		if _, err := SetAuthEnabled(t.Context(), "mcp", enabled); err == nil {
			t.Fatalf("auth state change initialized an absent root (enabled=%t)", enabled)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "config.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("auth state change created configuration: %v", err)
	}
}

func TestEnableMCPAuthRequiresMatchingStoredCredential(t *testing.T) {
	for _, fixture := range []string{"missing", "mismatched", "matching"} {
		t.Run(fixture, func(t *testing.T) {
			root := isolatedAuthRoot(t)
			cfg := config.Default()
			cfg.HTTP.MCP.Auth.Enabled = false
			cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("original")
			cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
			if err := config.Save(cfg); err != nil {
				t.Fatal(err)
			}
			if fixture != "missing" {
				value := "original"
				if fixture == "mismatched" {
					value = "different"
				}
				if err := auth.StoreToken(root, "mcp", value); err != nil {
					t.Fatal(err)
				}
			}
			service := NewSettingService()
			change := []SettingChange{{Key: "http.mcp.auth.enabled", Value: "true"}}
			if fixture != "matching" {
				if err := service.ValidateApply(t.Context(), change); err == nil {
					t.Fatal("validation accepted a missing or inconsistent credential")
				}
			}
			status, err := SetAuthEnabled(t.Context(), "mcp", true)
			if fixture == "matching" {
				if err != nil || !status.MCPEnabled {
					t.Fatalf("valid credential refused: status=%#v err=%v", status, err)
				}
			} else if err == nil {
				t.Fatal("enabled MCP auth without matching credential")
			}
			persisted, err := config.Load()
			if err != nil || persisted.HTTP.MCP.Auth.Enabled != (fixture == "matching") {
				t.Fatalf("unexpected persisted enabled state=%t err=%v", persisted.HTTP.MCP.Auth.Enabled, err)
			}
		})
	}
}

func TestSetAuthEnabledRejectsMissingCredentialEvenIfAlreadyEnabled(t *testing.T) {
	isolate := isolatedAuthRoot(t)
	cfg := config.Default()
	cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("original")
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	if _, err := SetAuthEnabled(t.Context(), "mcp", true); err == nil {
		t.Fatal("idempotent enable accepted a missing MCP credential")
	}
	if _, err := auth.LoadToken(isolate, "mcp"); !errors.Is(err, secretstore.ErrNotFound) {
		t.Fatalf("invalid enable unexpectedly wrote an MCP credential: %v", err)
	}
}

func TestRotateAuthTokenKeepsConfigAndSecretInSync(t *testing.T) {
	root := isolatedAuthRoot(t)
	initial := "original"
	cfg := config.Default()
	cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken(initial)
	cfg.HTTP.MCP.Port = 41022
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	if err := auth.StoreToken(root, "mcp", initial); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		newToken, status, err := RotateAuthToken(t.Context(), "mcp")
		if err != nil {
			t.Fatal(err)
		}
		if !status.MCPConfigured || !status.MCPEnabled || newToken == initial {
			t.Fatalf("invalid rotation result: %#v", status)
		}
		loaded, err := config.Load()
		if err != nil {
			t.Fatal(err)
		}
		stored, err := auth.LoadToken(root, "mcp")
		if err != nil || stored != newToken || !auth.VerifyToken(stored, loaded.HTTP.MCP.Auth.TokenHash) {
			t.Fatalf("persisted identity mismatch: %v", err)
		}
		if loaded.HTTP.MCP.Port != cfg.HTTP.MCP.Port || strings.Contains(loaded.HTTP.MCP.Auth.TokenHash, newToken) {
			t.Fatal("unrelated config lost or token stored in cleartext")
		}
		initial = newToken
	}
}

func TestRotateAuthTokenInterruptedPersistencePreservesRecoverableIdentity(t *testing.T) {
	for _, committed := range []bool{false, true} {
		name := "before_commit"
		if committed {
			name = "after_commit"
		}
		t.Run(name, func(t *testing.T) {
			root := isolatedAuthRoot(t)
			cfg := config.Default()
			cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("original")
			if err := config.Save(cfg); err != nil {
				t.Fatal(err)
			}
			if err := auth.StoreToken(root, "mcp", "original"); err != nil {
				t.Fatal(err)
			}
			rotated, status, err := rotateAuthTokenWithSave(t.Context(), "mcp", func(next config.Config) error {
				if committed {
					if err := config.Save(next); err != nil {
						return err
					}
				}
				return errors.New("injected interrupted persistence")
			})
			if committed {
				if err != nil || !status.RuntimeSyncPending {
					t.Fatalf("committed rotation must deliver a runtime reconciliation warning: status=%#v err=%v", status, err)
				}
			} else if !errors.Is(err, ErrConfigReconciliationRequired) {
				t.Fatalf("uncommitted persistence did not request reconciliation: %v", err)
			}
			persisted, err := config.Load()
			if err != nil {
				t.Fatal(err)
			}
			stored, err := auth.LoadToken(root, "mcp")
			if err != nil {
				t.Fatal(err)
			}
			if !auth.VerifyToken(stored, persisted.HTTP.MCP.Auth.TokenHash) {
				t.Fatal("interrupted persistence left mismatched secret and config hash")
			}
			if committed {
				if rotated == "" || stored != rotated || !status.MCPConfigured {
					t.Fatalf("committed credential became unrecoverable: token=%q status=%#v", rotated, status)
				}
			} else if rotated != "" || stored != "original" {
				t.Fatalf("uncommitted credential replaced previous identity: token=%q stored=%q", rotated, stored)
			}
		})
	}
}

func TestRotateAuthTokenRuntimeReloadFailureDeliversCommittedToken(t *testing.T) {
	root := isolatedAuthRoot(t)
	cfg := config.Default()
	cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("old-token")
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	if err := auth.StoreToken(root, "mcp", "old-token"); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "injected reload failure", http.StatusInternalServerError)
	}))
	defer server.Close()
	writeRuntimeState(t, root, runtimecontrol.State{
		PID: os.Getpid(), Address: strings.TrimPrefix(server.URL, "http://"), Token: "test-control-token", ConfigRoot: root,
	})
	dispatcher := NewDispatcher()
	if err := BindAuthOperations(dispatcher); err != nil {
		t.Fatal(err)
	}
	response, err := dispatcher.Dispatch(t.Context(), DispatchRequest{Operation: capability.AuthMCPRotate})
	if err != nil {
		t.Fatalf("lost committed token due to runtime reload failure: %v", err)
	}
	result, ok := response.Value.(AuthRotationResult)
	if !ok || result.Token == "" || !result.Status.RuntimeSyncPending || !result.Status.MCPConfigured {
		t.Fatalf("rotation did not expose token and pending status: %#v", response.Value)
	}
	stored, err := auth.LoadToken(root, "mcp")
	if err != nil || stored != result.Token {
		t.Fatal("returned token does not match persisted secret")
	}
	persisted, err := config.Load()
	if err != nil || !auth.VerifyToken(result.Token, persisted.HTTP.MCP.Auth.TokenHash) {
		t.Fatal("persisted MCP hash and returned token diverged")
	}
}
