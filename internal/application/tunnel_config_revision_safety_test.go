package application

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/tunnel"
)

const initialTunnelRevisionToken = "original-mcp-token"

func setupTunnelRevisionSafetyRoot(t *testing.T, tunnelConfig tunnel.Config) {
	t.Helper()
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	if err := configformat.SetRootPath(""); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	cfg := config.Default()
	cfg.Tunnel = tunnelConfig
	cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken(initialTunnelRevisionToken)
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	if err := auth.StoreToken(config.RootPath(), "mcp", initialTunnelRevisionToken); err != nil {
		t.Fatal(err)
	}
	if tunnelConfig.Admin.Verified || tunnelConfig.Admin.ReadAccess || tunnelConfig.Admin.ManageAccess {
		current, err := config.Load()
		if err != nil {
			t.Fatal(err)
		}
		current.Tunnel.Admin.Verified = tunnelConfig.Admin.Verified
		current.Tunnel.Admin.ReadAccess = tunnelConfig.Admin.ReadAccess
		current.Tunnel.Admin.ManageAccess = tunnelConfig.Admin.ManageAccess
		if err := config.SaveWithTunnelAdminVerification(current); err != nil {
			t.Fatal(err)
		}
	}
}

func rotateMCPTokenInTunnelResponse(w http.ResponseWriter, tokenResult chan<- string) bool {
	token, _, err := RotateAuthToken(context.Background(), "mcp")
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return false
	}
	tokenResult <- token
	return true
}

func assertTunnelMCPTokenRotationSurvived(t *testing.T, tokenResult <-chan string) {
	t.Helper()
	var token string
	select {
	case token = <-tokenResult:
	default:
		t.Fatal("remote fixture never rotated the MCP token")
	}
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	stored, err := auth.LoadToken(config.RootPath(), "mcp")
	if err != nil {
		t.Fatal(err)
	}
	if token == initialTunnelRevisionToken || !auth.VerifyToken(token, cfg.HTTP.MCP.Auth.TokenHash) || stored != token {
		t.Fatal("tunnel config write overwrote the rotated MCP credential hash")
	}
}

func TestVerifyTunnelAdminKeyPreservesConcurrentMCPTokenRotation(t *testing.T) {
	tokenResult := make(chan string, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/v1/tunnels" {
			http.Error(w, "unexpected request", http.StatusBadRequest)
			return
		}
		if !rotateMCPTokenInTunnelResponse(w, tokenResult) {
			return
		}
		_, _ = w.Write([]byte(`{"tunnels":[{"id":"tunnel_one","workspace_ids":["ws_admin"]}]}`))
	}))
	defer server.Close()
	setupTunnelRevisionSafetyRoot(t, tunnel.Config{
		Admin:               tunnel.AdminConfig{Key: "admin-secret", WorkspaceID: "ws_admin"},
		ControlPlaneBaseURL: server.URL,
	})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	count, _, err := VerifyTunnelAdminKey(ctx)
	if err != nil || count != 1 {
		t.Fatalf("verification count=%d err=%v", count, err)
	}
	assertTunnelMCPTokenRotationSurvived(t, tokenResult)
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.Tunnel.Admin.Verified || !cfg.Tunnel.Admin.ReadAccess || !cfg.Tunnel.Admin.ManageAccess {
		t.Fatalf("verification did not persist the current admin state: %+v", cfg.Tunnel.Admin)
	}
}

func TestVerifyTunnelAdminKeyRejectsStaleAdminScope(t *testing.T) {
	keyUpdated := make(chan error, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		scope := tunnel.AdminScope{WorkspaceID: "ws_new"}
		_, err := SetTunnelAdminKey(context.Background(), TunnelAdminKeyInput{Key: "new-admin-key", Scope: &scope})
		keyUpdated <- err
		_, _ = w.Write([]byte(`{"tunnels":[{"id":"tunnel_one","workspace_ids":["ws_admin"]}]}`))
	}))
	defer server.Close()
	setupTunnelRevisionSafetyRoot(t, tunnel.Config{
		Admin:               tunnel.AdminConfig{Key: "admin-secret", WorkspaceID: "ws_admin"},
		ControlPlaneBaseURL: server.URL,
	})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if _, _, err := VerifyTunnelAdminKey(ctx); !errors.Is(err, ErrTunnelConfigurationChanged) {
		t.Fatalf("stale verification was not rejected: %v", err)
	}
	if err := <-keyUpdated; err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Tunnel.Admin.Key != "new-admin-key" || cfg.Tunnel.Admin.WorkspaceID != "ws_new" || cfg.Tunnel.Admin.Verified {
		t.Fatalf("stale verification overwrote replacement admin credentials: %+v", cfg.Tunnel.Admin)
	}
}

func TestFailedTunnelAdminVerificationPreservesConcurrentMCPTokenRotation(t *testing.T) {
	tokenResult := make(chan string, 1)
	var once sync.Once
	var rotationErr error
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		once.Do(func() {
			var token string
			token, _, rotationErr = RotateAuthToken(context.Background(), "mcp")
			if rotationErr == nil {
				tokenResult <- token
			}
		})
		if rotationErr != nil {
			http.Error(w, "rotation failed", http.StatusInternalServerError)
			return
		}
		http.Error(w, "forbidden", http.StatusForbidden)
	}))
	defer server.Close()
	setupTunnelRevisionSafetyRoot(t, tunnel.Config{
		Admin:               tunnel.AdminConfig{Key: "admin-secret", WorkspaceID: "ws_admin", Verified: true, ReadAccess: true, ManageAccess: true},
		ControlPlaneBaseURL: server.URL,
	})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if _, _, err := VerifyTunnelAdminKey(ctx); err == nil {
		t.Fatal("failed verification unexpectedly succeeded")
	}
	if rotationErr != nil {
		t.Fatal(rotationErr)
	}
	assertTunnelMCPTokenRotationSurvived(t, tokenResult)
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Tunnel.Admin.Verified || cfg.Tunnel.Admin.ReadAccess || cfg.Tunnel.Admin.ManageAccess {
		t.Fatalf("failed verification retained stale admin access: %+v", cfg.Tunnel.Admin)
	}
}

func TestManagedTunnelSelectionPreservesConcurrentMCPTokenRotation(t *testing.T) {
	tokenResult := make(chan string, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !rotateMCPTokenInTunnelResponse(w, tokenResult) {
			return
		}
		_, _ = w.Write([]byte(`{"id":"tunnel_next","workspace_ids":["ws_admin"]}`))
	}))
	defer server.Close()
	setupTunnelRevisionSafetyRoot(t, tunnel.Config{
		ID: "tunnel_previous", APIKey: "runtime-original", ControlPlaneBaseURL: server.URL,
		Admin: tunnel.AdminConfig{Key: "admin-secret", WorkspaceID: "ws_admin", Verified: true, ReadAccess: true, ManageAccess: true},
	})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	result, err := GetManagedTunnel(ctx, "tunnel_next", ManagedTunnelOptions{Configure: true, RuntimeAPIKey: "runtime-new", Enable: true})
	if err != nil || !result.Configured {
		t.Fatalf("managed tunnel configuration failed: %+v err=%v", result, err)
	}
	assertTunnelMCPTokenRotationSurvived(t, tokenResult)
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Tunnel.ID != "tunnel_next" || cfg.Tunnel.APIKey != "runtime-new" {
		t.Fatalf("managed tunnel selection lost configured runtime: %+v", cfg.Tunnel)
	}
}

func TestSaveManagedTunnelConfigRejectsChangedTunnelIdentity(t *testing.T) {
	setupTunnelRevisionSafetyRoot(t, tunnel.Config{
		ID: "tunnel_original", APIKey: "runtime-original",
		Admin: tunnel.AdminConfig{Key: "admin-secret", WorkspaceID: "ws_admin", Verified: true, ReadAccess: true, ManageAccess: true},
	})
	previous, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	next := previous
	if err := configureManagedTunnel(&next, tunnel.Metadata{ID: "tunnel_next"}, "runtime-next", true); err != nil {
		t.Fatal(err)
	}
	scope := tunnel.AdminScope{WorkspaceID: "ws_new"}
	if _, err := SetTunnelAdminScope(t.Context(), scope); err != nil {
		t.Fatal(err)
	}
	if err := saveManagedTunnelConfig(t.Context(), previous, next, true); !errors.Is(err, ErrTunnelConfigurationChanged) {
		t.Fatalf("stale managed tunnel configuration was not rejected: %v", err)
	}
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Tunnel.Admin.WorkspaceID != "ws_new" || cfg.Tunnel.ID != "tunnel_original" {
		t.Fatalf("stale managed tunnel write replaced current tunnel state: %+v", cfg.Tunnel)
	}
}

func TestDeleteManagedTunnelPreservesConcurrentMCPTokenRotation(t *testing.T) {
	tokenResult := make(chan string, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodDelete {
			http.Error(w, "unexpected request", http.StatusBadRequest)
			return
		}
		if !rotateMCPTokenInTunnelResponse(w, tokenResult) {
			return
		}
		_, _ = w.Write([]byte(`{"id":"tunnel_selected","name":"Selected","organization_ids":["org_admin"]}`))
	}))
	defer server.Close()
	setupTunnelRevisionSafetyRoot(t, tunnel.Config{
		Enabled: true, ID: "tunnel_selected", APIKey: "runtime-secret", ControlPlaneBaseURL: server.URL,
		Admin: tunnel.AdminConfig{Key: "admin-secret", OrganizationID: "org_admin", Verified: true, ReadAccess: true, ManageAccess: true},
	})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	result, err := DeleteManagedTunnel(ctx, "tunnel_selected", true)
	if err != nil || !result.Cleared {
		t.Fatalf("delete did not clear selected tunnel: %+v err=%v", result, err)
	}
	assertTunnelMCPTokenRotationSurvived(t, tokenResult)
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Tunnel.ID != "" || cfg.Tunnel.APIKey != "" || cfg.Tunnel.Admin.Key != "admin-secret" {
		t.Fatalf("delete left runtime or cleared admin credentials: %+v", cfg.Tunnel)
	}
}

func TestDeleteManagedTunnelRejectsChangedAdminScopeBeforeLocalClear(t *testing.T) {
	scopeChanged := make(chan error, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		scope := tunnel.AdminScope{OrganizationID: "org_new"}
		_, err := SetTunnelAdminScope(context.Background(), scope)
		scopeChanged <- err
		_, _ = w.Write([]byte(`{"id":"tunnel_selected"}`))
	}))
	defer server.Close()
	setupTunnelRevisionSafetyRoot(t, tunnel.Config{
		Enabled: true, ID: "tunnel_selected", APIKey: "runtime-secret", ControlPlaneBaseURL: server.URL,
		Admin: tunnel.AdminConfig{Key: "admin-secret", OrganizationID: "org_admin", Verified: true, ReadAccess: true, ManageAccess: true},
	})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if _, err := DeleteManagedTunnel(ctx, "tunnel_selected", true); !errors.Is(err, ErrTunnelConfigurationChanged) {
		t.Fatalf("stale tunnel delete was not rejected: %v", err)
	}
	if err := <-scopeChanged; err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Tunnel.ID != "tunnel_selected" || cfg.Tunnel.APIKey != "runtime-secret" || cfg.Tunnel.Admin.OrganizationID != "org_new" {
		t.Fatalf("stale tunnel delete erased current config: %+v", cfg.Tunnel)
	}
}

func TestTelegramAuthorizedUserSerializesWithMCPTokenRotation(t *testing.T) {
	for _, reload := range []bool{false, true} {
		t.Run(map[bool]string{false: "persist", true: "reload"}[reload], func(t *testing.T) {
			setupTunnelRevisionSafetyRoot(t, tunnel.Config{})
			staticSettingTransactionMu.Lock()
			locked := true
			defer func() {
				if locked {
					staticSettingTransactionMu.Unlock()
				}
			}()
			started := make(chan struct{})
			updated := make(chan error, 1)
			go func() {
				close(started)
				_, err := SetTelegramAuthorizedUser(context.Background(), 12345, true, TelegramAuthorizationOptions{ReloadRuntime: reload})
				updated <- err
			}()
			<-started
			select {
			case err := <-updated:
				t.Fatalf("Telegram authorization bypassed config fence: %v", err)
			case <-time.After(60 * time.Millisecond):
			}
			staticSettingTransactionMu.Unlock()
			locked = false
			token, _, err := RotateAuthToken(t.Context(), "mcp")
			if err != nil {
				t.Fatal(err)
			}
			select {
			case err := <-updated:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("Telegram authorization blocked indefinitely")
			}
			cfg, err := config.Load()
			if err != nil {
				t.Fatal(err)
			}
			if !cfg.Telegram.Enabled || !slices.Contains(cfg.Telegram.AllowedUserIDs, 12345) || !auth.VerifyToken(token, cfg.HTTP.MCP.Auth.TokenHash) {
				t.Fatal("Telegram authorization and MCP token rotation did not preserve both changes")
			}
		})
	}
}

func TestTelegramConcurrentAuthorizedUsersPreservesBothUpdates(t *testing.T) {
	setupTunnelRevisionSafetyRoot(t, tunnel.Config{})
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for _, id := range []int64{123, 456} {
		wg.Add(1)
		go func(id int64) {
			defer wg.Done()
			_, err := SetTelegramAuthorizedUser(context.Background(), id, true, TelegramAuthorizationOptions{})
			errs <- err
		}(id)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(cfg.Telegram.AllowedUserIDs, []int64{123, 456}) {
		t.Fatalf("concurrent authorization lost an update: %v", cfg.Telegram.AllowedUserIDs)
	}
}
