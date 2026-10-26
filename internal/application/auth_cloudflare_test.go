package application

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/secretstore"
)

func TestCloudflareMCPAuthRotatesIndependently(t *testing.T) {
	root := isolatedAuthRoot(t)
	cfg := config.Default()
	cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("loopback-original")
	cfg.Integrations.Cloudflare.Auth.TokenHash = auth.HashToken("cloudflare-original")
	cfg.Integrations.Cloudflare.Quick.Enabled = true
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	for kind, token := range map[string]string{"mcp": "loopback-original", "cloudflare": "cloudflare-original"} {
		if err := auth.StoreToken(root, kind, token); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := SetAuthEnabled(t.Context(), "mcp", false); err != nil {
		t.Fatal(err)
	}
	token, status, err := RotateAuthToken(t.Context(), "cloudflare")
	if err != nil {
		t.Fatal(err)
	}
	if token == "" || token == "cloudflare-original" || status.MCPEnabled || !status.CloudflareEnabled || !status.CloudflareConfigured {
		t.Fatalf("incorrect independent Cloudflare rotation: %#v", status)
	}
	persisted, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if persisted.HTTP.MCP.Auth.TokenHash != auth.HashToken("loopback-original") || persisted.Integrations.Cloudflare.Auth.TokenHash == persisted.HTTP.MCP.Auth.TokenHash || !auth.VerifyToken(token, persisted.Integrations.Cloudflare.Auth.TokenHash) {
		t.Fatal("Cloudflare rotation touched loopback identity")
	}
	if loopbackToken, err := auth.LoadToken(root, "mcp"); err != nil || loopbackToken != "loopback-original" {
		t.Fatalf("loopback credential was changed: %v", err)
	}
	if cfToken, err := auth.LoadToken(root, "cloudflare"); err != nil || cfToken != token {
		t.Fatalf("Cloudflare token not saved independently: %v", err)
	}
	rotatedLoopback, _, err := RotateAuthToken(t.Context(), "mcp")
	if err != nil || rotatedLoopback == "" || rotatedLoopback == "loopback-original" {
		t.Fatalf("loopback rotation failed with Cloudflare enabled: %v", err)
	}
	persisted, err = config.Load()
	if err != nil || !auth.VerifyToken(token, persisted.Integrations.Cloudflare.Auth.TokenHash) {
		t.Fatalf("loopback rotation altered Cloudflare auth hash: %v", err)
	}
	if cfToken, err := auth.LoadToken(root, "cloudflare"); err != nil || cfToken != token {
		t.Fatalf("loopback rotation altered Cloudflare bearer account: %v", err)
	}
	if _, err := SetAuthEnabled(t.Context(), "cloudflare", false); err == nil {
		t.Fatal("public Cloudflare ingress allowed disabling Cloudflare bearer auth")
	}
	persisted.Integrations.Cloudflare.Quick.Enabled = false
	if err := config.Save(persisted); err != nil {
		t.Fatal(err)
	}
	if next, err := SetAuthEnabled(t.Context(), "cloudflare", false); err != nil || next.CloudflareEnabled {
		t.Fatalf("Cloudflare auth cannot be disabled independently once ingress is off: %#v %v", next, err)
	}
}

func TestCloudflareMCPAuthRecoveryIsExplicitAndIndependent(t *testing.T) {
	root := isolatedAuthRoot(t)
	cfg := config.Default()
	cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("loopback-stable")
	cfg.Integrations.Cloudflare.Auth.TokenHash = auth.HashToken("cloudflare-original")
	cfg.Integrations.Cloudflare.Managed.Enabled = true
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	if err := auth.StoreToken(root, "mcp", "loopback-stable"); err != nil {
		t.Fatal(err)
	}
	if err := auth.StoreToken(root, "cloudflare", "incorrect-cloudflare"); err != nil {
		t.Fatal(err)
	}
	if token, _, err := RotateAuthToken(t.Context(), "cloudflare"); err == nil || token != "" {
		t.Fatal("ordinary Cloudflare rotation replaced an inconsistent credential")
	}
	token, status, err := RecoverAuthToken(t.Context(), "cloudflare")
	if err != nil || token == "" || !status.CloudflareConfigured {
		t.Fatalf("explicit Cloudflare recovery failed: %#v %v", status, err)
	}
	persisted, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if !auth.VerifyToken(token, persisted.Integrations.Cloudflare.Auth.TokenHash) || persisted.HTTP.MCP.Auth.TokenHash != cfg.HTTP.MCP.Auth.TokenHash {
		t.Fatal("Cloudflare recovery modified loopback identity")
	}
	if loopbackToken, err := auth.LoadToken(root, "mcp"); err != nil || loopbackToken != "loopback-stable" {
		t.Fatalf("loopback token changed after CF recovery: %v", err)
	}
	presented, err := NewSettingService().Present(t.Context(), "integrations.cloudflare.auth.token")
	if err != nil || presented.Value == token || presented.Value == "" {
		t.Fatalf("Cloudflare secret leaked or preview unavailable: %#v %v", presented, err)
	}
	rotated, err := NewSettingService().Rotate(t.Context(), "integrations.cloudflare.auth.token")
	if err != nil || rotated.Value == "" || rotated.Value == token {
		t.Fatalf("Cloudflare credential registry rotation failed: %#v %v", rotated, err)
	}
}

func TestCloudflareMCPAuthEnableRequiresItsOwnStoredCredential(t *testing.T) {
	root := isolatedAuthRoot(t)
	cfg := config.Default()
	cfg.Integrations.Cloudflare.Auth.Enabled = false
	cfg.Integrations.Cloudflare.Auth.TokenHash = auth.HashToken("cloudflare")
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	if _, err := SetAuthEnabled(t.Context(), "cloudflare", true); err == nil {
		t.Fatal("Cloudflare authentication enabled without its credential")
	}
	if err := auth.StoreToken(root, "mcp", "cloudflare"); err != nil {
		t.Fatal(err)
	}
	if _, err := SetAuthEnabled(t.Context(), "cloudflare", true); err == nil {
		t.Fatal("loopback token was used as Cloudflare authentication")
	}
	if err := auth.StoreToken(root, "cloudflare", "cloudflare"); err != nil {
		t.Fatal(err)
	}
	if status, err := SetAuthEnabled(t.Context(), "cloudflare", true); err != nil || !status.CloudflareEnabled {
		t.Fatalf("valid Cloudflare authentication refused: %#v %v", status, err)
	}
}

func TestRecoverLegacyCloudflareBearerWithMissingStoredToken(t *testing.T) {
	for _, oldHash := range []string{"present", "missing"} {
		t.Run(oldHash, func(t *testing.T) {
			root := isolatedAuthRoot(t)
			cfg := config.Default()
			if oldHash == "present" {
				cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("lost-legacy-secret")
			}
			if err := config.Save(cfg); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(root, "config.json")
			data, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			var raw map[string]any
			if err := json.Unmarshal(data, &raw); err != nil {
				t.Fatal(err)
			}
			cf := raw["integrations"].(map[string]any)["cloudflare"].(map[string]any)
			delete(cf, "auth")
			cf["quick"].(map[string]any)["enabled"] = true
			data, err = json.Marshal(raw)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := config.Load(); err == nil {
				t.Fatal("missing legacy bearer was silently accepted")
			}
			token, status, err := RecoverAuthToken(t.Context(), "cloudflare")
			if err != nil || token == "" || !status.CloudflareEnabled || !status.CloudflareConfigured {
				t.Fatalf("explicit legacy recovery failed: %#v %v", status, err)
			}
			persisted, err := config.Load()
			if err != nil || !auth.VerifyToken(token, persisted.Integrations.Cloudflare.Auth.TokenHash) || !persisted.Integrations.Cloudflare.Quick.Enabled {
				t.Fatalf("legacy ingress was not repaired: %v", err)
			}
			if _, err := auth.LoadToken(root, "mcp"); !errors.Is(err, secretstore.ErrNotFound) {
				t.Fatalf("legacy recovery unexpectedly added an MCP token: %v", err)
			}
		})
	}
}

func TestCloudflareMCPAuthRotationFailurePreservesCredentialRevision(t *testing.T) {
	for _, committed := range []bool{false, true} {
		name := "before_config_write"
		if committed {
			name = "after_config_write"
		}
		t.Run(name, func(t *testing.T) {
			root := isolatedAuthRoot(t)
			cfg := config.Default()
			cfg.Integrations.Cloudflare.Auth.TokenHash = auth.HashToken("original-cloudflare")
			cfg.Integrations.Cloudflare.Quick.Enabled = true
			cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("original-loopback")
			if err := config.Save(cfg); err != nil {
				t.Fatal(err)
			}
			for kind, token := range map[string]string{"cloudflare": "original-cloudflare", "mcp": "original-loopback"} {
				if err := auth.StoreToken(root, kind, token); err != nil {
					t.Fatal(err)
				}
			}
			token, status, err := rotateAuthTokenWithSave(t.Context(), "cloudflare", func(next config.Config) error {
				if committed {
					if err := config.Save(next); err != nil {
						return err
					}
				}
				return errors.New("simulated interrupted save")
			})
			if committed {
				if err != nil || !status.RuntimeSyncPending || token == "" {
					t.Fatalf("committed rotation result was lost: %#v %v", status, err)
				}
			} else if token != "" || !errors.Is(err, ErrConfigReconciliationRequired) {
				t.Fatalf("uncommitted rotation was incorrectly delivered: token=%q err=%v", token, err)
			}
			persisted, err := config.Load()
			if err != nil {
				t.Fatal(err)
			}
			cloudflareToken, err := auth.LoadToken(root, "cloudflare")
			if err != nil || !auth.VerifyToken(cloudflareToken, persisted.Integrations.Cloudflare.Auth.TokenHash) {
				t.Fatalf("interrupted CF rotation left invalid hash/secret: %v", err)
			}
			if committed {
				if cloudflareToken != token {
					t.Fatal("committed Cloudflare token is not the delivered token")
				}
			} else if cloudflareToken != "original-cloudflare" {
				t.Fatal("interrupted rotation overwrote old Cloudflare bearer")
			}
			if loopbackToken, err := auth.LoadToken(root, "mcp"); err != nil || loopbackToken != "original-loopback" || persisted.HTTP.MCP.Auth.TokenHash != cfg.HTTP.MCP.Auth.TokenHash {
				t.Fatalf("interrupted CF rotation modified loopback identity: %v", err)
			}
		})
	}
}
