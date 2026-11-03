package cli

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/spf13/cobra"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
)

func TestWaitRuntimeHTTPReadyRequiresOnlyMCPListener(t *testing.T) {
	mcp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/health" {
			http.NotFound(w, r)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer mcp.Close()
	cfg := config.Default()
	cfg.HTTP.MCP.Port = testServerPort(t, mcp.Listener.Addr())
	if err := waitRuntimeHTTPReady(context.Background(), cfg, time.Second); err != nil {
		t.Fatal(err)
	}
}

func TestWaitRuntimeHTTPReadyRejectsMissingMCPListener(t *testing.T) {
	missing, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	missingPort := testServerPort(t, missing.Addr())
	_ = missing.Close()
	cfg := config.Default()
	cfg.HTTP.MCP.Port = missingPort
	cfg.HTTP.MCP.Enabled = true
	err = waitRuntimeHTTPReady(context.Background(), cfg, 100*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "server listeners did not become ready") {
		t.Fatalf("error = %v", err)
	}
}

func TestTunnelOnlyRuntimeRequiresNoHTTPListeners(t *testing.T) {
	cfg := config.Default()
	cfg.HTTP.MCP.Enabled = false
	bindings, err := openHTTPBindings(cfg, listenerPlan{Hosts: []string{"127.0.0.1"}})
	if err != nil {
		t.Fatal(err)
	}
	defer bindings.CloseUnstarted()
	if len(bindings.mcpListeners) != 0 {
		t.Fatalf("tunnel-only listener count = %d", len(bindings.mcpListeners))
	}
	if err := waitRuntimeHTTPReady(context.Background(), cfg, 10*time.Millisecond); err != nil {
		t.Fatalf("tunnel-only HTTP readiness = %v", err)
	}
}

func TestHTTPListenerCandidateCancellationCannotChangeExistingOwner(t *testing.T) {
	address := listenerPlan{Hosts: []string{"127.0.0.1"}}
	cfg := config.Default()
	cfg.HTTP.MCP.Enabled = true
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cfg.HTTP.MCP.Port = testServerPort(t, probe.Addr())
	_ = probe.Close()
	previous, err := openHTTPBindingsExactContext(context.Background(), cfg, address)
	if err != nil {
		t.Fatal(err)
	}
	defer previous.CloseUnstarted()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if candidate, err := openHTTPBindingsExactContext(ctx, cfg, address); !errors.Is(err, context.Canceled) || candidate != nil {
		t.Fatalf("canceled candidate opened a listener: %v %+v", err, candidate)
	}
	if len(previous.mcpListeners) != 1 {
		t.Fatal("failed candidate stole old listener")
	}
	if candidate, err := openHTTPBindingsExactContext(context.Background(), cfg, address); err == nil {
		candidate.CloseUnstarted()
		t.Fatal("competing candidate stole old HTTP port")
	}
	if err := previous.Shutdown(); err != nil {
		t.Fatal(err)
	}
	newBindings, err := openHTTPBindingsExactContext(context.Background(), cfg, address)
	if err != nil {
		t.Fatalf("old listener shutdown did not release just HTTP port: %v", err)
	}
	newBindings.CloseUnstarted()
}

func TestRuntimeLifecycleStartingStopsAfterCoreRuntimeIsReady(t *testing.T) {
	tests := map[string]bool{
		"bootstrapping":     true,
		"listeners_ready":   false,
		"tunnel_connecting": false,
		"ready":             false,
		"reloading":         false,
		"stopping":          false,
		"unknown":           true,
	}
	for state, want := range tests {
		t.Run(state, func(t *testing.T) {
			if got := runtimeLifecycleStarting(state); got != want {
				t.Fatalf("runtimeLifecycleStarting(%q) = %t, want %t", state, got, want)
			}
		})
	}
}

func TestRuntimeReadinessComponentsUseNotificationServiceReadiness(t *testing.T) {
	cfg := config.Default()
	cfg.Notifications.Approval.Enabled = true
	cfg.Notifications.Approval.Shell = true
	cfg.Notifications.Completion.Enabled = true
	cfg.Notifications.Completion.Shell = true
	overview := application.StatusOverview{
		RuntimeRunning:               false,
		ApprovalNotificationsReady:   true,
		CompletionNotificationsReady: false,
	}
	components := runtimeReadinessComponents(cfg, overview, "bootstrapping")
	byID := make(map[string]runtimecontrol.ReadinessComponent, len(components))
	for _, component := range components {
		byID[component.ID] = component
	}
	approval, ok := byID["approval-notifications"]
	if !ok || !approval.Configured || !approval.Ready {
		t.Fatalf("approval notification readiness = %#v", approval)
	}
	completion, ok := byID["completion-notifications"]
	if !ok || !completion.Configured || completion.Ready {
		t.Fatalf("completion notification readiness = %#v", completion)
	}
}

func TestOpenHTTPBindingsIgnoresOccupiedLegacyAdminPort(t *testing.T) {
	occupied, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer occupied.Close()
	cfg := config.Default()
	cfg.HTTP.MCP.Enabled = false
	bindings, err := openHTTPBindings(cfg, listenerPlan{Hosts: []string{"127.0.0.1"}})
	if err != nil {
		t.Fatal(err)
	}
	defer bindings.CloseUnstarted()
	if len(bindings.mcpListeners) != 0 || len(bindings.servers) != 0 {
		t.Fatalf("retired Admin unexpectedly created/fell back a listener: %#v", bindings)
	}
}

func TestServeIgnoresEnabledLegacyAdminPortAndReloadPreservesMCP(t *testing.T) {
	defer configformat.SetRootPath("")
	root := t.TempDir()
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	admin, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	mcp, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	mcpPort := testServerPort(t, mcp.Addr())
	if err := mcp.Close(); err != nil {
		t.Fatal(err)
	}
	cfg := config.Default()
	cfg.HTTP.MCP.Port = mcpPort
	cfg.HTTP.MCP.Enabled = true
	cfg.HTTP.MCP.Auth.Enabled = false
	cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
	cfg.Tunnel.Enabled = false
	if err := config.Save(cfg); err != nil {
		t.Fatalf("obsolete Admin auth/occupied port should be inert: %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	cmd := &cobra.Command{Use: "test"}
	cmd.SetContext(ctx)
	cmd.SetOut(io.Discard)
	cmd.SetErr(io.Discard)
	done := make(chan error, 1)
	go func() { done <- runServer(cmd, nil) }()
	stopped := false
	defer func() {
		cancel()
		if stopped {
			return
		}
		select {
		case <-done:
		case <-time.After(12 * time.Second):
			t.Error("MCP-only runtime did not stop after cancellation")
		}
	}()
	deadline := time.Now().Add(6 * time.Second)
	var status runtimeStatusResult
	for time.Now().Before(deadline) {
		queryCtx, queryCancel := context.WithTimeout(t.Context(), 350*time.Millisecond)
		current, statusErr := requestRuntimeStatus(queryCtx)
		queryCancel()
		if statusErr == nil && current.Lifecycle == "ready" {
			status = current
			break
		}
		if statusErr != nil && !runtimecontrol.IsUnavailable(statusErr) {
			t.Fatal(statusErr)
		}
		time.Sleep(30 * time.Millisecond)
	}
	if status.Lifecycle != "ready" || !status.ServerEnabled || status.ServerPort != mcpPort {
		t.Fatalf("legacy Admin changed MCP-only runtime identity: %#v", status)
	}
	// This test verifies the listener lifecycle, not the HTTP client's
	// keep-alive pool. Do not leave idle test-owned sockets alive while the
	// server attempts a bounded graceful shutdown.
	client := &http.Client{Timeout: time.Second, Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true}}
	for _, test := range []struct {
		path string
		want int
	}{
		{"/health", http.StatusOK},
		{"/api/health", http.StatusNotFound},
		{"/api/workspaces", http.StatusNotFound},
		{"/admin/", http.StatusNotFound},
		{"/oauth/callback/session-old", http.StatusNotFound},
		{"/", http.StatusNotFound},
	} {
		response, err := client.Get("http://127.0.0.1:" + strconv.Itoa(mcpPort) + test.path)
		if err != nil {
			t.Fatalf("MCP server request %s: %v", test.path, err)
		}
		_ = response.Body.Close()
		if response.StatusCode != test.want {
			t.Fatalf("MCP server path %s status=%d want %d", test.path, response.StatusCode, test.want)
		}
	}
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	reloadCtx, reloadCancel := context.WithTimeout(t.Context(), 5*time.Second)
	reload, err := requestRuntimeReload(reloadCtx)
	reloadCancel()
	if err != nil {
		t.Fatal(err)
	}
	if reload.NetworkRestarted || reload.ServerPort != mcpPort {
		t.Fatalf("legacy Admin config restarted MCP listener: %#v", reload)
	}
	response, err := client.Get("http://127.0.0.1:" + strconv.Itoa(mcpPort) + "/health")
	if err != nil {
		t.Fatalf("MCP listener failed after legacy Admin reload: %v", err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("MCP listener health after Admin reload: %d", response.StatusCode)
	}
	if err := requestRuntimeShutdown(t.Context()); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		stopped = true
		if err != nil && !errors.Is(err, context.Canceled) {
			t.Fatalf("MCP-only runtime shutdown: %v", err)
		}
	case <-time.After(12 * time.Second):
		t.Fatal("MCP-only runtime did not stop after private-control shutdown")
	}
}

func TestExplicitHTTPOnUnconfiguredTunnelKeepsMCPHTTPRuntimeAvailable(t *testing.T) {
	defer configformat.SetRootPath("")
	root := t.TempDir()
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := testServerPort(t, listener.Addr())
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}

	cfg := config.Default()
	cfg.HTTP.MCP.Port = port
	cfg.HTTP.MCP.Enabled = true
	cfg.HTTP.MCP.Auth.Enabled = false
	cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cmd := &cobra.Command{Use: "test"}
	cmd.SetContext(ctx)
	cmd.SetOut(io.Discard)
	cmd.SetErr(io.Discard)
	done := make(chan error, 1)
	go func() { done <- runServer(cmd, nil) }()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		status, statusErr := requestRuntimeStatus(context.Background())
		if statusErr == nil {
			if status.Starting || status.Lifecycle != "ready" {
				time.Sleep(25 * time.Millisecond)
				continue
			}
			if !status.ServerEnabled || !status.TunnelEnabled || status.TunnelConfigured || status.TunnelRunning {
				t.Fatalf("default-on unconfigured tunnel runtime status=%#v", status)
			}
			response, requestErr := http.Get("http://127.0.0.1:" + strconv.Itoa(port) + "/health")
			if requestErr != nil {
				t.Fatalf("local MCP HTTP health request failed: %v", requestErr)
			}
			_ = response.Body.Close()
			if response.StatusCode != http.StatusOK {
				t.Fatalf("local MCP HTTP health status=%d", response.StatusCode)
			}
			if err := requestRuntimeShutdown(context.Background()); err != nil {
				t.Fatal(err)
			}
			select {
			case err := <-done:
				if err != nil && !errors.Is(err, context.Canceled) {
					t.Fatal(err)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("default-on local MCP HTTP runtime did not stop")
			}
			return
		}
		if !runtimecontrol.IsUnavailable(statusErr) {
			t.Fatal(statusErr)
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("default-on local MCP HTTP runtime did not become ready")
}

func TestTunnelOnlyServePublishesRuntimeControl(t *testing.T) {
	defer configformat.SetRootPath("")
	root := t.TempDir()
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	cfg := config.Default()
	cfg.HTTP.MCP.Enabled = false
	cfg.HTTP.MCP.Auth.Enabled = false
	cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
	controlPlane := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/poll") {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"commands":[]}`)
	}))
	defer controlPlane.Close()
	cfg.Tunnel.Enabled = true
	cfg.Tunnel.ID = "tunnel_00000000000000000000000000000000"
	cfg.Tunnel.APIKey = "runtime-test"
	cfg.Tunnel.ControlPlaneBaseURL = controlPlane.URL
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cmd := &cobra.Command{Use: "test"}
	cmd.SetContext(ctx)
	cmd.SetOut(io.Discard)
	cmd.SetErr(io.Discard)
	done := make(chan error, 1)
	go func() { done <- runServer(cmd, nil) }()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		status, err := requestRuntimeStatus(context.Background())
		if err == nil {
			if status.ServerEnabled || !status.TunnelEnabled {
				t.Fatalf("tunnel-only status=%#v", status)
			}
			if status.Starting || status.Lifecycle != "ready" {
				time.Sleep(25 * time.Millisecond)
				continue
			}
			if err := requestRuntimeShutdown(context.Background()); err != nil {
				t.Fatal(err)
			}
			select {
			case err := <-done:
				if err != nil && !errors.Is(err, context.Canceled) {
					t.Fatal(err)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("tunnel-only serve did not stop")
			}
			return
		}
		if !runtimecontrol.IsUnavailable(err) {
			t.Fatal(err)
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("tunnel-only runtime control was not published")
}

func TestCloudflareAuthRotationReloadsRunningServerWithoutRestart(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	defer configformat.SetRootPath("")
	if err := configformat.SetRootPath(""); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := testServerPort(t, listener.Addr())
	_ = listener.Close()
	cfg := config.Default()
	cfg.HTTP.MCP.Enabled = true
	cfg.HTTP.MCP.Port = port
	cfg.HTTP.MCP.Auth.Enabled = false
	cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
	cfg.Tunnel.Enabled = false
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	if _, _, err := application.RotateAuthToken(t.Context(), "cloudflare"); err != nil {
		t.Fatal(err)
	}
	previous, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	serverCmd := &cobra.Command{Use: "serve-test"}
	serverCmd.SetContext(ctx)
	serverCmd.SetOut(io.Discard)
	serverCmd.SetErr(io.Discard)
	done := make(chan error, 1)
	go func() { done <- runServer(serverCmd, nil) }()
	defer func() {
		cancel()
		select {
		case <-done:
		case <-time.After(12 * time.Second):
			t.Error("test runtime failed to stop")
		}
	}()
	deadline := time.Now().Add(6 * time.Second)
	var before runtimeStatusResult
	for time.Now().Before(deadline) {
		probeCtx, probeCancel := context.WithTimeout(t.Context(), 350*time.Millisecond)
		before, err = requestRuntimeStatus(probeCtx)
		probeCancel()
		if err == nil && before.Lifecycle == "ready" {
			break
		}
		if err != nil && !runtimecontrol.IsUnavailable(err) {
			t.Fatal(err)
		}
		time.Sleep(30 * time.Millisecond)
	}
	if before.Lifecycle != "ready" {
		t.Fatal("test runtime did not become ready")
	}
	var output bytes.Buffer
	cmd := newRootCommand()
	cmd.SetOut(&output)
	cmd.SetErr(&output)
	cmd.SetArgs([]string{"transport", "cloudflare", "auth", "rotate"})
	if err := cmd.Execute(); err != nil {
		t.Fatalf("running Cloudflare auth rotation failed: %v", err)
	}
	if !strings.Contains(output.String(), "Token rotated") || strings.Contains(output.String(), "runtime sync pending") {
		t.Fatal("Cloudflare auth rotation did not report successful runtime activation")
	}
	updated, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if updated.Integrations.Cloudflare.Auth.TokenHash == previous.Integrations.Cloudflare.Auth.TokenHash {
		t.Fatal("Cloudflare auth credential hash did not rotate")
	}
	after, err := requestRuntimeStatus(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	fingerprint, err := config.RuntimeFingerprint(updated)
	if err != nil {
		t.Fatal(err)
	}
	revision, err := config.Revision()
	if err != nil {
		t.Fatal(err)
	}
	if after.PID != before.PID || after.RunID != before.RunID || after.ConfigFingerprint != fingerprint || after.ServerPort != port {
		t.Fatal("Cloudflare auth rotation restarted the runtime or left configuration out of sync")
	}
	if after.ConfigGeneration != revision || after.ConfigGeneration <= before.ConfigGeneration {
		t.Fatalf("runtime reported a stale applied config generation after successful reload: before=%d after=%d persisted=%d", before.ConfigGeneration, after.ConfigGeneration, revision)
	}
}

func testServerPort(t *testing.T, address net.Addr) int {
	t.Helper()
	_, portText, err := net.SplitHostPort(address.String())
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	return port
}
