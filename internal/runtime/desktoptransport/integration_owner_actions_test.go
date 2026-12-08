package desktoptransport

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/cftunnel"
	"go.mewis.me/codemcp/internal/integrations/rtk"
	"go.mewis.me/codemcp/internal/secretstore"
)

type integrationActionHarness struct {
	t          *testing.T
	dispatcher *application.Dispatcher
}

func newIntegrationActionHarness(t *testing.T) *integrationActionHarness {
	t.Helper()
	root := filepath.Join(t.TempDir(), "config")
	t.Setenv(configformat.EnvConfigDir, root)
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	return &integrationActionHarness{t: t, dispatcher: application.NewDispatcher()}
}

func (h *integrationActionHarness) call(id capability.ID, input any, confirmed bool) ([]byte, error) {
	h.t.Helper()
	rawInput, err := json.Marshal(input)
	if err != nil {
		h.t.Fatal(err)
	}
	payload, err := json.Marshal(InvokePayload{Input: rawInput, Confirmed: confirmed})
	if err != nil {
		h.t.Fatal(err)
	}
	value, err := dispatchDesktopOperation(context.Background(), h.dispatcher, string(id), payload)
	if err != nil {
		return nil, err
	}
	body, marshalErr := json.Marshal(value)
	if marshalErr != nil {
		h.t.Fatal(marshalErr)
	}
	return body, nil
}

func (h *integrationActionHarness) mustCode(label string, err error, code application.ErrorCode) {
	h.t.Helper()
	if err == nil || application.ErrorCodeOf(err) != code {
		h.t.Fatalf("%s expected %s, got %v", label, code, err)
	}
}

func TestDesktopTypeSafeProbeIsExplicitAndUsesStoredCredentialOnly(t *testing.T) {
	harness := newIntegrationActionHarness(t)
	restore := secretstore.UseMemoryForTesting()
	defer restore()
	cfg := config.Default()
	cfg.Tunnel.Enabled = false
	cfg.HTTP.MCP.Auth.TokenHash = "mcp-configured-hash"
	cfg.Integrations.TypeSafe.Enabled = true
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	var failing atomic.Bool
	var seenAuth atomic.Value
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		seenAuth.Store(r.Header.Get("Authorization") + r.Header.Get("X-Api-Key") + r.Header.Get("X-Goog-Api-Key"))
		if failing.Load() {
			http.Error(w, "provider unavailable", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"models":[{"name":"`+cfg.Integrations.TypeSafe.Model+`"}]}`)
	}))
	defer provider.Close()
	service := application.NewTypeSafeService()
	service.HTTPClient = provider.Client()
	service.BaseURL = provider.URL
	if err := application.BindTypeSafeOperations(harness.dispatcher, service); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TYPESAFE_API_KEY", "ignored-environment-credential")

	for _, id := range []capability.ID{capability.IntegrationTypeSafeStatus, capability.IntegrationTypeSafeDoctor} {
		input := any(map[string]any{})
		if id == capability.IntegrationTypeSafeDoctor {
			input = map[string]any{"probe": false}
		}
		if _, err := harness.call(id, input, false); err != nil {
			t.Fatalf("%s failed: %v", id, err)
		}
	}
	if calls.Load() != 0 {
		t.Fatal("passive status or local doctor reached the provider")
	}
	if _, err := harness.call(capability.IntegrationTypeSafeProbe, map[string]any{}, false); err == nil {
		t.Fatal("probe without a stored credential unexpectedly succeeded")
	}
	if calls.Load() != 0 {
		t.Fatal("probe without a stored credential reached the provider")
	}
	const secret = "typesafe-desktop-owner-secret"
	if _, err := application.NewSettingService().Set(t.Context(), "integrations.typesafe.api_key", secret); err != nil {
		t.Fatal(err)
	}
	body, err := harness.call(capability.IntegrationTypeSafeProbe, map[string]any{}, false)
	if err != nil {
		t.Fatalf("explicit probe failed: %v", err)
	}
	var probed application.TypeSafeProbeResult
	if err := json.Unmarshal(body, &probed); err != nil || !probed.Provider.ModelAvailable || probed.Status.State != application.TypeSafeReady {
		t.Fatalf("probe result: %+v err=%v", probed, err)
	}
	if calls.Load() != 1 || !strings.Contains(seenAuth.Load().(string), secret) {
		t.Fatalf("probe did not use exactly the stored credential once: calls=%d", calls.Load())
	}
	if bytes.Contains(body, []byte(secret)) || bytes.Contains(body, []byte("ignored-environment-credential")) {
		t.Fatal("probe response disclosed a credential")
	}
	failing.Store(true)
	body, err = harness.call(capability.IntegrationTypeSafeProbe, map[string]any{}, false)
	if err == nil || bytes.Contains(body, []byte(secret)) || strings.Contains(err.Error(), secret) {
		t.Fatalf("provider failure must be a sanitized error: %v", err)
	}
	if status, statusErr := harness.call(capability.IntegrationTypeSafeStatus, map[string]any{}, false); statusErr != nil || bytes.Contains(status, []byte(secret)) {
		t.Fatalf("status after provider failure: %v", statusErr)
	}
	harness.mustCode("doctor with unknown field", func() error {
		_, err := harness.call(capability.IntegrationTypeSafeDoctor, map[string]any{"probe": false, "unknown": true}, false)
		return err
	}(), application.ErrorInvalidArgument)
}

type cfProbeFixtureManager struct {
	calls []string
}

func (m *cfProbeFixtureManager) status() cftunnel.Status {
	return cftunnel.Status{Platform: "fixture/amd64", Source: cftunnel.SourceUnavailable, ManagedSupported: true}
}
func (m *cfProbeFixtureManager) Status() (cftunnel.Status, error) {
	m.calls = append(m.calls, "status")
	return m.status(), nil
}
func (m *cfProbeFixtureManager) Probe(context.Context) (cftunnel.ProbeResult, error) {
	m.calls = append(m.calls, "probe")
	return cftunnel.ProbeResult{Status: m.status()}, nil
}
func (m *cfProbeFixtureManager) Install(context.Context) (cftunnel.InstallResult, error) {
	m.calls = append(m.calls, "install")
	return cftunnel.InstallResult{Status: m.status()}, nil
}
func (m *cfProbeFixtureManager) Update(context.Context) (cftunnel.InstallResult, error) {
	m.calls = append(m.calls, "update")
	return cftunnel.InstallResult{Status: m.status()}, nil
}
func (m *cfProbeFixtureManager) Remove() (cftunnel.RemoveResult, error) {
	m.calls = append(m.calls, "remove")
	return cftunnel.RemoveResult{Status: m.status()}, nil
}
func (m *cfProbeFixtureManager) ResolvePath() (string, error) { return "", os.ErrNotExist }

func TestDesktopCloudflareProbeIsExplicitAndStandaloneAssetActionsStayUnavailable(t *testing.T) {
	harness := newIntegrationActionHarness(t)
	if err := config.Save(config.Default()); err != nil {
		t.Fatal(err)
	}
	manager := &cfProbeFixtureManager{}
	if err := application.BindCFTunnelOperations(harness.dispatcher, application.NewCFTunnelServiceWithManager(manager)); err != nil {
		t.Fatal(err)
	}
	if _, err := harness.call(capability.IntegrationCFStatus, map[string]any{}, false); err != nil {
		t.Fatal(err)
	}
	for _, call := range manager.calls {
		if call == "probe" {
			t.Fatal("passive Cloudflare status executed a probe")
		}
	}
	body, err := harness.call(capability.IntegrationCFProbe, map[string]any{}, false)
	if err != nil {
		t.Fatalf("explicit probe failed: %v", err)
	}
	var probed cftunnel.ProbeResult
	if err := json.Unmarshal(body, &probed); err != nil || probed.Status.Verified || probed.Status.Source != cftunnel.SourceUnavailable {
		t.Fatalf("probe fabricated availability: %+v err=%v", probed, err)
	}
	probes := 0
	for _, call := range manager.calls {
		if call == "probe" {
			probes++
		}
	}
	if probes != 1 {
		t.Fatalf("explicit probe ran %d times", probes)
	}
	before := len(manager.calls)
	for _, id := range []capability.ID{capability.IntegrationCFInstall, capability.IntegrationCFUpdate, capability.IntegrationCFRemove} {
		for _, confirmed := range []bool{false, true} {
			_, err := harness.call(id, map[string]any{}, confirmed)
			harness.mustCode(string(id), err, application.ErrorUnsupported)
		}
	}
	if len(manager.calls) != before {
		t.Fatal("standalone Cloudflare asset action reached the manager")
	}
}

func TestDesktopManagedExecutableInstallIsConfirmedVerifiedAndNeverActivatesUnverifiedAssets(t *testing.T) {
	harness := newIntegrationActionHarness(t)
	t.Setenv("PATH", t.TempDir())
	cfg := config.Default()
	cfg.Tunnel.Enabled = false
	cfg.Integrations.RTK.Enabled = true
	cfg.Integrations.CodeGraph.Enabled = true
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	var downloads atomic.Int32
	hostile := &http.Client{Transport: roundTripFunction(func(request *http.Request) (*http.Response, error) {
		downloads.Add(1)
		return &http.Response{
			StatusCode: http.StatusOK, Header: http.Header{}, Request: request,
			Body: io.NopCloser(strings.NewReader("not-the-pinned-release-archive")),
		}, nil
	})}
	rtkRoot := filepath.Join(t.TempDir(), "rtk-assets")
	codegraphRoot := filepath.Join(t.TempDir(), "codegraph-assets")
	rtkService := &application.RTKService{
		LoadConfig: config.Load, SetField: application.SetConfigField, ManagedRoot: rtkRoot, HTTPClient: hostile,
	}
	codegraphService := &application.CodeGraphService{LoadConfig: config.Load, ManagedRoot: codegraphRoot, HTTPClient: hostile}
	if err := application.BindRTKOperations(harness.dispatcher, rtkService); err != nil {
		t.Fatal(err)
	}
	if err := application.BindCodeGraphOperations(harness.dispatcher, codegraphService); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{capability.IntegrationRTKInstall, capability.IntegrationCodeGraphInstall} {
		if !requiresDesktopConfirmation(lookupTunnelOwnerSpec(t, id)) {
			t.Fatalf("%s must require explicit Desktop confirmation", id)
		}
		_, err := harness.call(id, map[string]any{}, false)
		harness.mustCode("unconfirmed "+string(id), err, application.ErrorInvalidArgument)
	}
	if downloads.Load() != 0 {
		t.Fatal("unconfirmed install downloaded an asset")
	}
	if _, err := harness.call(capability.IntegrationRTKInstall, map[string]any{}, true); err == nil {
		t.Fatal("RTK install accepted an archive that does not match the pinned checksum")
	}
	if downloads.Load() == 0 {
		t.Fatal("confirmed RTK install did not exercise the managed download owner")
	}
	if entries, err := os.ReadDir(filepath.Join(rtkRoot, "rtk")); err == nil {
		for _, entry := range entries {
			if _, statErr := os.Stat(filepath.Join(rtkRoot, "rtk", entry.Name(), "manifest.json")); statErr == nil {
				t.Fatalf("unverified RTK asset was activated: %s", entry.Name())
			}
		}
	}
	body, err := harness.call(capability.IntegrationRTKStatus, map[string]any{}, false)
	if err != nil {
		t.Fatal(err)
	}
	var status rtk.Status
	if err := json.Unmarshal(body, &status); err != nil || status.Verified || status.ManagedInstalled || status.Path != "" {
		t.Fatalf("failed install left a verified executable: %+v err=%v", status, err)
	}

	// Global resolution inspects PATH only and never installs or downloads.
	before := downloads.Load()
	body, err = harness.call(capability.IntegrationRTKInstallGlobal, map[string]any{}, false)
	if err != nil {
		t.Fatalf("RTK global resolution failed: %v", err)
	}
	var global rtk.GlobalResolutionResult
	if err := json.Unmarshal(body, &global); err != nil || global.Available || global.Path != "" {
		t.Fatalf("empty PATH fabricated an RTK executable: %+v err=%v", global, err)
	}
	body, err = harness.call(capability.IntegrationCodeGraphInstallGlobal, map[string]any{}, false)
	if err != nil {
		t.Fatalf("CodeGraph global resolution failed: %v", err)
	}
	var codegraphGlobal struct {
		Available bool   `json:"available"`
		Path      string `json:"path"`
	}
	if err := json.Unmarshal(body, &codegraphGlobal); err != nil || codegraphGlobal.Available || codegraphGlobal.Path != "" {
		t.Fatalf("empty PATH fabricated a CodeGraph executable: %s err=%v", body, err)
	}
	if downloads.Load() != before {
		t.Fatal("global resolution downloaded an asset")
	}
	// Probe without any executable is an explicit owner error, not readiness.
	for _, id := range []capability.ID{capability.IntegrationRTKProbe, capability.IntegrationCodeGraphProbe} {
		if _, err := harness.call(id, map[string]any{}, false); err == nil {
			t.Fatalf("%s reported success without an executable", id)
		}
	}
	before = downloads.Load()
	if _, err := harness.call(capability.IntegrationCodeGraphInstall, map[string]any{}, true); err == nil {
		t.Fatal("CodeGraph install accepted an archive that does not match the pinned checksum")
	}
	if downloads.Load() == before {
		t.Fatal("confirmed CodeGraph install did not exercise the managed download owner")
	}
	body, err = harness.call(capability.IntegrationCodeGraphStatus, map[string]any{}, false)
	if err != nil {
		t.Fatal(err)
	}
	var codegraphStatus struct {
		ManagedInstalled bool `json:"managed_installed"`
		Resolution       struct {
			Verified bool `json:"verified"`
		} `json:"resolution"`
	}
	if err := json.Unmarshal(body, &codegraphStatus); err != nil || codegraphStatus.ManagedInstalled || codegraphStatus.Resolution.Verified {
		t.Fatalf("failed CodeGraph install left a verified executable: %s err=%v", body, err)
	}
}

func TestDesktopPathExecutableResolutionAndProbeUseOwnerOnPOSIX(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture requires mode and shebang semantics")
	}
	harness := newIntegrationActionHarness(t)
	bin := t.TempDir()
	script := func(name, output string) {
		if err := os.WriteFile(filepath.Join(bin, name), []byte("#!/bin/sh\necho "+output+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	script("rtk", "rtk-0.49.0")
	script("codegraph", "1.6.0")
	t.Setenv("PATH", bin)
	cfg := config.Default()
	cfg.Tunnel.Enabled = false
	cfg.Integrations.RTK.Enabled = true
	cfg.Integrations.CodeGraph.Enabled = true
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	if err := application.BindRTKOperations(harness.dispatcher, &application.RTKService{
		LoadConfig: config.Load, SetField: application.SetConfigField, ManagedRoot: t.TempDir(),
	}); err != nil {
		t.Fatal(err)
	}
	if err := application.BindCodeGraphOperations(harness.dispatcher, &application.CodeGraphService{
		LoadConfig: config.Load, ManagedRoot: t.TempDir(),
	}); err != nil {
		t.Fatal(err)
	}
	body, err := harness.call(capability.IntegrationRTKInstallGlobal, map[string]any{}, false)
	if err != nil {
		t.Fatal(err)
	}
	var global rtk.GlobalResolutionResult
	if err := json.Unmarshal(body, &global); err != nil || !global.Available || global.Path != filepath.Join(bin, "rtk") {
		t.Fatalf("PATH executable not resolved by Go: %+v err=%v", global, err)
	}
	body, err = harness.call(capability.IntegrationRTKProbe, map[string]any{}, false)
	if err != nil {
		t.Fatal(err)
	}
	var probe rtk.ProbeResult
	if err := json.Unmarshal(body, &probe); err != nil || probe.Path != filepath.Join(bin, "rtk") || !strings.Contains(probe.Version, "0.49.0") {
		t.Fatalf("RTK probe: %+v err=%v", probe, err)
	}
	body, err = harness.call(capability.IntegrationCodeGraphProbe, map[string]any{}, false)
	if err != nil {
		t.Fatal(err)
	}
	var codegraphProbe struct {
		Path    string `json:"path"`
		Version string `json:"version"`
	}
	if err := json.Unmarshal(body, &codegraphProbe); err != nil || codegraphProbe.Version != "1.6.0" || codegraphProbe.Path == "" {
		t.Fatalf("CodeGraph probe: %s err=%v", body, err)
	}
}

func TestDesktopBrowserAndChatGPTWebActionsAreExplicitConfirmedAndNeverFabricateLogin(t *testing.T) {
	harness := newIntegrationActionHarness(t)
	cfg := config.Default()
	cfg.Tunnel.Enabled = false
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	var detections, interactive atomic.Int32
	detect := func(_ context.Context, options browser.Options) browser.Capability {
		detections.Add(1)
		return browser.Capability{State: browser.StateUnavailable, Enabled: true, Reason: "fixture browser absent"}
	}
	browserService := application.NewBrowserIntegrationService()
	browserService.Detect = detect
	chatgpt := application.NewChatGPTWebService()
	chatgpt.Detect = detect
	chatgpt.RunInteractive = func(context.Context, browser.InteractiveBrowserOptions) error {
		interactive.Add(1)
		return errors.New("interactive browser must not start without a browser")
	}
	if err := application.BindBrowserIntegrationOperations(harness.dispatcher, browserService); err != nil {
		t.Fatal(err)
	}
	if err := application.BindChatGPTWebOperations(harness.dispatcher, chatgpt); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{capability.IntegrationBrowserStatus, capability.IntegrationChatGPTWebStatus} {
		if _, err := harness.call(id, map[string]any{}, false); err != nil {
			t.Fatalf("%s failed: %v", id, err)
		}
	}
	for _, id := range []capability.ID{capability.IntegrationBrowserDoctor, capability.IntegrationChatGPTWebDoctor} {
		if _, err := harness.call(id, map[string]any{}, false); err != nil {
			t.Logf("%s reported an owner diagnostic error: %v", id, err)
		}
	}
	for _, id := range []capability.ID{capability.IntegrationChatGPTWebLogin, capability.IntegrationChatGPTWebLogout} {
		if !requiresDesktopConfirmation(lookupTunnelOwnerSpec(t, id)) {
			t.Fatalf("%s must require explicit Desktop confirmation", id)
		}
		_, err := harness.call(id, map[string]any{}, false)
		harness.mustCode("unconfirmed "+string(id), err, application.ErrorInvalidArgument)
	}
	if interactive.Load() != 0 {
		t.Fatal("an unconfirmed login launched an interactive browser")
	}
	_, err := harness.call(capability.IntegrationChatGPTWebLogout, map[string]any{"force": true, "unknown": true}, true)
	harness.mustCode("logout with unknown field", err, application.ErrorInvalidArgument)
	_, err = harness.call(capability.IntegrationChatGPTWebLogout, map[string]any{"force": "yes"}, true)
	harness.mustCode("logout with non-boolean force", err, application.ErrorInvalidArgument)
	body, err := harness.call(capability.IntegrationChatGPTWebStatus, map[string]any{}, false)
	if err != nil {
		t.Fatal(err)
	}
	var status struct {
		Authenticated bool `json:"authenticated"`
	}
	if err := json.Unmarshal(body, &status); err != nil || status.Authenticated {
		t.Fatalf("ChatGPT Web fabricated an authenticated state without a browser: %s err=%v", body, err)
	}
	if _, err := harness.call(capability.IntegrationChatGPTWebLogin, map[string]any{}, true); err == nil {
		t.Fatal("login succeeded without a usable browser")
	}
	if interactive.Load() != 0 {
		t.Fatal("login launched an interactive browser although detection reported it unavailable")
	}
	if _, err := harness.call(capability.IntegrationChatGPTWebLogout, map[string]any{"force": true}, true); err != nil {
		t.Logf("force logout with nothing to remove returned: %v", err)
	}
}

type roundTripFunction func(*http.Request) (*http.Response, error)

func (fn roundTripFunction) RoundTrip(request *http.Request) (*http.Response, error) {
	return fn(request)
}
