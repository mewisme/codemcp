package cli

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	cftunnel "go.mewis.me/cf-tunnel"
	"go.mewis.me/codemcp/internal/app"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/secretstore"
)

type fakeCloudflareTunnel struct {
	ctx        context.Context
	url        string
	id         string
	routes     cftunnel.RouteConfig
	configured bool
}

func TestCloudflareIngressReloadIgnoresBackendAuthenticationChanges(t *testing.T) {
	base := config.Default()
	base.Integrations.Cloudflare.Quick.Enabled = true
	base.Integrations.Cloudflare.Managed.Enabled = true
	base.Integrations.Cloudflare.Managed.TokenEnv = "CM_SECRET_CF_TOKEN"
	for _, tc := range []struct {
		name          string
		change        func(*config.Config)
		wantUnchanged bool
	}{
		{"bearer rotation", func(next *config.Config) { next.Integrations.Cloudflare.Auth.TokenHash = "rotated-hash" }, true},
		{"auth enabled", func(next *config.Config) {
			next.Integrations.Cloudflare.Auth.Enabled = !next.Integrations.Cloudflare.Auth.Enabled
		}, true},
		{"legacy bearer setting", func(next *config.Config) {
			next.Integrations.Cloudflare.Auth.LegacyBearer = !next.Integrations.Cloudflare.Auth.LegacyBearer
		}, true},
		{"quick connection", func(next *config.Config) { next.Integrations.Cloudflare.Quick.Enabled = false }, false},
		{"managed connection", func(next *config.Config) { next.Integrations.Cloudflare.Managed.Enabled = false }, false},
		{"managed token source", func(next *config.Config) { next.Integrations.Cloudflare.Managed.TokenEnv = "CM_SECRET_CF_NEW_TOKEN" }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			next := base
			tc.change(&next)
			if got := cloudflareIngressConfigEqual(base, next); got != tc.wantUnchanged {
				t.Fatalf("connection config unchanged=%t, want %t", got, tc.wantUnchanged)
			}
			if tc.wantUnchanged && !networkConfigEqual(base, next) {
				t.Fatal("backend auth changes should not restart HTTP listeners")
			}
		})
	}
}

func (t *fakeCloudflareTunnel) PublicURL() string                    { return t.url }
func (t *fakeCloudflareTunnel) TunnelID() string                     { return t.id }
func (t *fakeCloudflareTunnel) Routes() (cftunnel.RouteConfig, bool) { return t.routes, t.configured }
func (t *fakeCloudflareTunnel) WaitUntilReady(context.Context) error { return nil }
func (t *fakeCloudflareTunnel) Wait() error {
	<-t.ctx.Done()
	return t.ctx.Err()
}

func TestCloudflareQuickIngressUsesAuthenticatedMCPHandler(t *testing.T) {
	cfg := config.Default()
	cfg.Integrations.Cloudflare.Quick.Enabled = true
	cfg.Integrations.Cloudflare.Auth.TokenHash = "configured-hash"
	handler := http.NewServeMux()
	started := 0
	service, err := startCloudflareIngressWith(t.Context(), cfg, handler, make(chan error, 2), func(ctx context.Context, got cftunnel.Config) (cloudflareTunnel, error) {
		started++
		if got.Handler != handler || got.OriginURL != "" || got.Token != "" {
			t.Fatalf("Quick Tunnel must use in-memory handler only: %#v", got)
		}
		return &fakeCloudflareTunnel{ctx: ctx, url: "https://example.trycloudflare.com"}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if started != 1 || len(service.urls) != 1 {
		t.Fatalf("expected one Quick ingress: count=%d URLs=%v", started, service.urls)
	}
	service.Shutdown()
}

func TestCloudflareQuickCoreProvidesRealMCPWithoutHTTPListener(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	cfg.Integrations.Cloudflare.Quick.Enabled = true
	cfg.Integrations.Cloudflare.Auth.TokenHash = "configured-hash"
	if cfg.HTTP.MCP.Enabled || !cfg.Integrations.Cloudflare.Quick.Enabled {
		t.Fatal("Quick Tunnel must not enable a direct HTTP listener")
	}
	runtime, err := app.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer runtime.Stop()
	bindings, err := openHTTPBindings(cfg, listenerPlan{Hosts: []string{"127.0.0.1"}})
	if err != nil {
		t.Fatal(err)
	}
	defer bindings.CloseUnstarted()
	if len(bindings.mcpListeners) != 0 {
		t.Fatal("standalone Quick Tunnel opened a direct HTTP listener")
	}
	for _, tc := range []struct {
		path   string
		status int
	}{{"/health", http.StatusOK}, {"/mcp", http.StatusUnauthorized}} {
		response := httptest.NewRecorder()
		runtime.MCPHandler().ServeHTTP(response, httptest.NewRequest(http.MethodGet, tc.path, nil))
		if response.Code != tc.status {
			t.Fatalf("MCP handler %s returned %d, want %d", tc.path, response.Code, tc.status)
		}
	}
}

func TestCloudflareManagedRequiresTokenEnvironmentAndSuppliesInMemoryHandler(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	cfg.Integrations.Cloudflare.Auth.TokenHash = "configured-hash"
	cfg.Integrations.Cloudflare.Managed.Enabled = true
	cfg.Integrations.Cloudflare.Managed.TokenEnv = "CM_SECRET_TEST_CONNECTOR_TOKEN"
	t.Setenv(cfg.Integrations.Cloudflare.Managed.TokenEnv, "")
	startCount := 0
	handler := http.NewServeMux()
	starter := func(ctx context.Context, got cftunnel.Config) (cloudflareTunnel, error) {
		startCount++
		if got.Token == "" || got.Handler != handler || got.OriginURL != "" {
			t.Fatalf("managed tunnel must combine token with in-memory handler")
		}
		return &fakeCloudflareTunnel{
			ctx:        ctx,
			id:         "2bfc84a2-8393-46b7-b3f5-56f7c778a311",
			configured: true,
			routes: cftunnel.RouteConfig{Routes: []cftunnel.Route{
				{Hostname: "managed.example.com", Path: "^/mcp", Service: "http://127.0.0.1:5555"},
				{Service: "http_status:404"},
			}},
		}, nil
	}
	_, err := startCloudflareIngressWith(t.Context(), cfg, handler, make(chan error, 2), starter)
	if err == nil || !strings.Contains(err.Error(), "unset") || startCount != 0 {
		t.Fatalf("unset token did not fail closed: %v, starts=%d", err, startCount)
	}
	t.Setenv(cfg.Integrations.Cloudflare.Managed.TokenEnv, "secret-invalid-token")
	_, err = startCloudflareIngressWith(t.Context(), cfg, handler, make(chan error, 2), starter)
	if err == nil || strings.Contains(err.Error(), "secret-invalid-token") || startCount != 0 {
		t.Fatalf("invalid token leaked or reached tunnel: %v starts=%d", err, startCount)
	}
	payload, err := json.Marshal(map[string]string{"a": "test-account", "t": "2bfc84a2-8393-46b7-b3f5-56f7c778a311", "s": base64.StdEncoding.EncodeToString([]byte("connector-secret"))})
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(cfg.Integrations.Cloudflare.Managed.TokenEnv, base64.StdEncoding.EncodeToString(payload))
	service, err := startCloudflareIngressWith(t.Context(), cfg, handler, make(chan error, 2), starter)
	if err != nil {
		t.Fatal(err)
	}
	if startCount != 1 || len(service.ids) != 1 {
		t.Fatalf("managed connectors=%d IDs=%v", startCount, service.ids)
	}
	if _, managedID, managedURL := service.endpoints(); managedID != "2bfc84a2-8393-46b7-b3f5-56f7c778a311" || managedURL != "https://managed.example.com/mcp" {
		t.Fatalf("managed connector URL=%q ID=%q", managedURL, managedID)
	}
	service.Shutdown()
	stored, err := secretstore.New(config.RootPath()).Get(config.CloudflareManagedSecretName)
	if err != nil || stored == "" {
		t.Fatalf("managed connector token not persisted: %v", err)
	}
	t.Setenv(cfg.Integrations.Cloudflare.Managed.TokenEnv, "")
	service, err = startCloudflareIngressWith(t.Context(), cfg, handler, make(chan error, 2), starter)
	if err != nil || startCount != 2 {
		t.Fatalf("managed connector must restart without env: count=%d err=%v", startCount, err)
	}
	service.Shutdown()
	cfg.Integrations.Cloudflare.Managed.TokenEnv = ""
	if err := config.ValidateCloudflare(cfg); err != nil {
		t.Fatalf("managed secret-only configuration rejected: %v", err)
	}
	service, err = startCloudflareIngressWith(t.Context(), cfg, handler, make(chan error, 2), starter)
	if err != nil || startCount != 3 {
		t.Fatalf("managed connector must run without token_env after import: count=%d err=%v", startCount, err)
	}
	service.Shutdown()
}

func TestCloudflareFailedStartDoesNotExposeHandler(t *testing.T) {
	cfg := config.Default()
	cfg.Integrations.Cloudflare.Auth.TokenHash = "configured-hash"
	cfg.Integrations.Cloudflare.Quick.Enabled = true
	want := errors.New("connection refused")
	service, err := startCloudflareIngressWith(t.Context(), cfg, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}), make(chan error, 1), func(context.Context, cftunnel.Config) (cloudflareTunnel, error) {
		return nil, want
	})
	if service != nil || !errors.Is(err, want) {
		t.Fatalf("failure should not publish ingress: %v %v", service, err)
	}
}

func TestCloudflareShutdownDoesNotReportFailure(t *testing.T) {
	cfg := config.Default()
	cfg.Integrations.Cloudflare.Auth.TokenHash = "configured-hash"
	cfg.Integrations.Cloudflare.Quick.Enabled = true
	errorsCh := make(chan error, 2)
	service, err := startCloudflareIngressWith(t.Context(), cfg, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}), errorsCh, func(ctx context.Context, _ cftunnel.Config) (cloudflareTunnel, error) {
		return &fakeCloudflareTunnel{ctx: ctx}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	service.Shutdown()
	select {
	case got := <-errorsCh:
		t.Fatalf("ordinary stop reported unexpected error: %v", got)
	case <-time.After(10 * time.Millisecond):
	}
}

func TestCloudflareModesContinueIndependentlyAfterOneFailure(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	cfg.Integrations.Cloudflare.Auth.TokenHash = "configured-hash"
	cfg.Integrations.Cloudflare.Quick.Enabled = true
	cfg.Integrations.Cloudflare.Managed.Enabled = true
	cfg.Integrations.Cloudflare.Managed.TokenEnv = "CM_SECRET_TEST_CONCURRENT_TOKEN"
	payload, err := json.Marshal(map[string]string{"a": "test-account", "t": "2bfc84a2-8393-46b7-b3f5-56f7c778a311", "s": base64.StdEncoding.EncodeToString([]byte("connector-secret"))})
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(cfg.Integrations.Cloudflare.Managed.TokenEnv, base64.StdEncoding.EncodeToString(payload))
	handler := http.NewServeMux()
	starts := 0
	service, err := startCloudflareIngressWith(t.Context(), cfg, handler, make(chan error, 2), func(ctx context.Context, options cftunnel.Config) (cloudflareTunnel, error) {
		starts++
		if options.Handler != handler {
			t.Fatal("both modes must share authenticated in-memory MCP handler")
		}
		if options.Token == "" {
			return nil, errors.New("quick unavailable")
		}
		return &fakeCloudflareTunnel{ctx: ctx, id: "2bfc84a2-8393-46b7-b3f5-56f7c778a311"}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer service.Shutdown()
	if starts != 2 || len(service.ids) != 1 || len(service.urls) != 0 || len(service.warnings) != 1 {
		t.Fatalf("quick failure must not cancel managed connector: starts=%d service=%+v", starts, service)
	}
	service.Shutdown()
	t.Setenv(cfg.Integrations.Cloudflare.Managed.TokenEnv, "invalid")
	if err := secretstore.New(config.RootPath()).Clear(config.CloudflareManagedSecretName); err != nil {
		t.Fatal(err)
	}
	service, err = startCloudflareIngressWith(t.Context(), cfg, handler, make(chan error, 2), func(ctx context.Context, options cftunnel.Config) (cloudflareTunnel, error) {
		if options.Token != "" {
			t.Fatal("invalid managed token should not be connected")
		}
		return &fakeCloudflareTunnel{ctx: ctx, url: "https://isolated.trycloudflare.com"}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer service.Shutdown()
	if len(service.urls) != 1 || len(service.ids) != 0 || len(service.warnings) != 1 {
		t.Fatalf("managed failure must not cancel quick connector: %+v", service)
	}
}
