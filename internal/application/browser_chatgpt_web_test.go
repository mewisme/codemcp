package application

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/idgen"
	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

type fakeChatGPTBrowserRuntime struct {
	mu       sync.Mutex
	tab      *fakeChatGPTBrowserTab
	snapshot browser.ManagerSnapshot
	closed   bool
	acquired []string
	released []string
}

type fakeDesktopChatGPTRuntime struct {
	*fakeChatGPTBrowserRuntime
	mu           sync.Mutex
	profile      chatgptweb.DesktopProfileStatus
	primary      *fakeChatGPTBrowserTab
	prepareCalls int
	verifyCalls  []bool
	logoutCalls  int
}

func newFakeDesktopChatGPTRuntime(profile chatgptweb.DesktopProfileStatus) *fakeDesktopChatGPTRuntime {
	return &fakeDesktopChatGPTRuntime{
		fakeChatGPTBrowserRuntime: &fakeChatGPTBrowserRuntime{snapshot: browser.ManagerSnapshot{State: browser.ManagerRunning, Running: true, MaxTabs: max(1, profile.Capacity)}},
		profile:                   profile,
		primary:                   newFakeChatGPTBrowserTab(),
	}
}

func (runtime *fakeDesktopChatGPTRuntime) ProfileStatus() chatgptweb.DesktopProfileStatus {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	return runtime.profile
}

func (runtime *fakeDesktopChatGPTRuntime) AcquirePrimary(context.Context) (browser.BrowserTab, error) {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	if !runtime.profile.Available {
		return nil, errors.New("desktop profile unavailable")
	}
	runtime.profile.PrimaryAttached = true
	return runtime.primary, nil
}

func (runtime *fakeDesktopChatGPTRuntime) AcquireEffortProbe(ctx context.Context) (browser.BrowserTab, func(context.Context) error, error) {
	key, err := idgen.New("probe", 8)
	if err != nil {
		return nil, nil, err
	}
	lease, err := runtime.Acquire(ctx, key)
	if err != nil {
		return nil, nil, err
	}
	tab, ok := runtime.Tab(lease.AgentID)
	if !ok {
		_ = runtime.Release(context.Background(), lease.AgentID)
		return nil, nil, errors.New("desktop effort probe test tab unavailable")
	}
	return tab, func(releaseCtx context.Context) error { return runtime.Release(releaseCtx, lease.AgentID) }, nil
}

func (runtime *fakeDesktopChatGPTRuntime) PrepareLogin(context.Context) error {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	runtime.prepareCalls++
	return nil
}

func (runtime *fakeDesktopChatGPTRuntime) VerifyLogin(_ context.Context, authenticated bool) error {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	runtime.verifyCalls = append(runtime.verifyCalls, authenticated)
	runtime.profile.Ready = authenticated
	return nil
}

func (runtime *fakeDesktopChatGPTRuntime) Logout(context.Context) error {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	runtime.logoutCalls++
	runtime.profile.Ready = false
	runtime.profile.PrimaryAttached = false
	return nil
}

func (runtime *fakeDesktopChatGPTRuntime) calls() (int, []bool, int) {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	return runtime.prepareCalls, append([]bool(nil), runtime.verifyCalls...), runtime.logoutCalls
}

func (runtime *fakeChatGPTBrowserRuntime) Acquire(_ context.Context, agentID string) (browser.LeaseSnapshot, error) {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	if runtime.closed {
		return browser.LeaseSnapshot{}, browser.ErrManagerClosed
	}
	if runtime.tab == nil {
		runtime.tab = newFakeChatGPTBrowserTab()
	}
	runtime.snapshot.State = browser.ManagerRunning
	runtime.snapshot.Running = true
	runtime.snapshot.ActiveLeases++
	runtime.acquired = append(runtime.acquired, agentID)
	return browser.LeaseSnapshot{AgentID: agentID, TabID: runtime.tab.ID(), State: browser.LeaseActive}, nil
}

func (runtime *fakeChatGPTBrowserRuntime) Tab(agentID string) (browser.BrowserTab, bool) {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	if runtime.closed || runtime.snapshot.ActiveLeases == 0 || runtime.tab == nil || agentID == "" {
		return nil, false
	}
	return runtime.tab, true
}

func (runtime *fakeChatGPTBrowserRuntime) Lease(agentID string) (browser.LeaseSnapshot, bool) {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	if runtime.closed || runtime.snapshot.ActiveLeases == 0 || agentID == "" {
		return browser.LeaseSnapshot{}, false
	}
	return browser.LeaseSnapshot{AgentID: agentID, TabID: runtime.tab.ID(), State: browser.LeaseActive}, true
}

func (runtime *fakeChatGPTBrowserRuntime) Touch(string) error { return nil }

func (runtime *fakeChatGPTBrowserRuntime) Release(_ context.Context, agentID string) error {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	if runtime.snapshot.ActiveLeases == 0 {
		return browser.ErrLeaseNotFound
	}
	runtime.snapshot.ActiveLeases--
	runtime.released = append(runtime.released, agentID)
	return nil
}

func (runtime *fakeChatGPTBrowserRuntime) Snapshot() browser.ManagerSnapshot {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	return runtime.snapshot
}

func (runtime *fakeChatGPTBrowserRuntime) Close(context.Context) error {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	runtime.closed = true
	runtime.snapshot.State = browser.ManagerClosed
	runtime.snapshot.Running = false
	runtime.snapshot.ActiveLeases = 0
	return nil
}

func (runtime *fakeChatGPTBrowserRuntime) CloseIfIdle(ctx context.Context) error {
	runtime.mu.Lock()
	if runtime.snapshot.ActiveLeases != 0 {
		runtime.mu.Unlock()
		return browser.ErrActiveLeases
	}
	runtime.mu.Unlock()
	return runtime.Close(ctx)
}

func (runtime *fakeChatGPTBrowserRuntime) closedSnapshot() bool {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	return runtime.closed
}

type fakeChatGPTBrowserTab struct {
	mu          sync.Mutex
	id          string
	navigations []string
	done        chan struct{}
	err         error
}

func newFakeChatGPTBrowserTab() *fakeChatGPTBrowserTab {
	return &fakeChatGPTBrowserTab{id: "tab-auth", done: make(chan struct{})}
}

func (tab *fakeChatGPTBrowserTab) ID() string { return tab.id }

func (tab *fakeChatGPTBrowserTab) Navigate(_ context.Context, url string) error {
	tab.mu.Lock()
	defer tab.mu.Unlock()
	tab.navigations = append(tab.navigations, url)
	return nil
}

func (tab *fakeChatGPTBrowserTab) Evaluate(context.Context, string, any) error { return nil }
func (tab *fakeChatGPTBrowserTab) Done() <-chan struct{}                       { return tab.done }

func (tab *fakeChatGPTBrowserTab) Err() error {
	tab.mu.Lock()
	defer tab.mu.Unlock()
	return tab.err
}

func (tab *fakeChatGPTBrowserTab) Close(context.Context) error { return nil }

func (tab *fakeChatGPTBrowserTab) navigationSnapshot() []string {
	tab.mu.Lock()
	defer tab.mu.Unlock()
	return append([]string(nil), tab.navigations...)
}

type sequenceAuthProbe struct {
	mu       sync.Mutex
	evidence []chatgptweb.AuthEvidence
	index    int
}

func (probe *sequenceAuthProbe) Probe(context.Context, browser.BrowserTab) (chatgptweb.AuthEvidence, error) {
	probe.mu.Lock()
	defer probe.mu.Unlock()
	if len(probe.evidence) == 0 {
		return chatgptweb.AuthEvidence{}, errors.New("no auth evidence")
	}
	index := probe.index
	if index >= len(probe.evidence) {
		index = len(probe.evidence) - 1
	}
	probe.index++
	return probe.evidence[index], nil
}

func TestBrowserIntegrationStatusDistinguishesUnavailableAndRunning(t *testing.T) {
	cfg := config.Default()
	root := t.TempDir()
	service := &BrowserIntegrationService{
		LoadConfig: func() (config.Config, error) { return cfg, nil },
		Root:       func() string { return root },
		Detect: func(context.Context, browser.Options) browser.Capability {
			return browser.Capability{State: browser.StateUnavailable, Enabled: true, Reason: "no supported browser"}
		},
	}
	status, err := service.Status(context.Background())
	if err != nil || status.State != BrowserIntegrationUnavailable || status.Running {
		t.Fatalf("unavailable status=%#v err=%v", status, err)
	}

	profile := applicationTestProfile(root)
	lock, ok, err := browser.TryAcquireProfile(profile)
	if err != nil || !ok {
		t.Fatalf("profile lock ok=%t err=%v", ok, err)
	}
	defer lock.Release()
	service.Detect = func(context.Context, browser.Options) browser.Capability {
		return applicationTestCapability(profile)
	}
	status, err = service.Status(context.Background())
	if err != nil || status.State != BrowserIntegrationRunning || !status.Running {
		t.Fatalf("running status=%#v err=%v", status, err)
	}
}

func TestBrowserIntegrationStatusIsPassiveAndDoctorUsesExplicitVerification(t *testing.T) {
	cfg := config.Default()
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	var calls []browser.Options
	verifyCalls := 0
	service := &BrowserIntegrationService{
		LoadConfig: func() (config.Config, error) { return cfg, nil },
		Root:       func() string { return root },
		Detect: func(_ context.Context, options browser.Options) browser.Capability {
			calls = append(calls, options)
			return applicationTestCapability(profile)
		},
		Verify: func(_ context.Context, capability browser.Capability) browser.ProbeResult {
			verifyCalls++
			return browser.ProbeResult{Usable: true, Graphical: capability.Graphical, Family: capability.Family, Version: "154.0.0.0"}
		},
	}
	if _, err := service.Status(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 1 || !calls[0].Passive {
		t.Fatalf("status detection options=%#v", calls)
	}
	if _, err := service.Doctor(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 2 || !calls[1].Passive {
		t.Fatalf("doctor detection options=%#v", calls)
	}
	if verifyCalls != 1 {
		t.Fatalf("doctor verification calls=%d want=1", verifyCalls)
	}
}

func TestBrowserIntegrationMinimizedModeStillRequiresGraphicalSession(t *testing.T) {
	cfg := config.Default()
	cfg.Integrations.Browser.Minimized = true
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	service := &BrowserIntegrationService{
		LoadConfig: func() (config.Config, error) { return cfg, nil },
		Root:       func() string { return root },
		Detect: func(_ context.Context, options browser.Options) browser.Capability {
			capability := applicationTestCapability(profile)
			capability.Graphical = false
			return capability
		},
		Verify: func(_ context.Context, capability browser.Capability) browser.ProbeResult {
			return browser.ProbeResult{Usable: false, Graphical: capability.Graphical, Family: capability.Family, Reason: "no graphical browser session is available"}
		},
	}
	status, err := service.Status(context.Background())
	if err != nil || !status.Minimized || status.Graphical {
		t.Fatalf("minimized status=%#v err=%v", status, err)
	}
	result, err := service.Doctor(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, check := range result.Checks {
		if check.ID == "graphical" && check.OK {
			t.Fatalf("minimized doctor accepted missing graphical session: %#v", check)
		}
	}
}

func TestChatGPTWebStatusStateMatrix(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	baseCfg := applicationChatGPTWebConfig()
	service := newApplicationChatGPTWebTestService(root, baseCfg, profile)

	tests := []struct {
		name   string
		mutate func(*config.Config)
		setup  func()
		detect browser.Capability
		want   chatgptweb.State
	}{
		{name: "disabled", mutate: func(cfg *config.Config) { cfg.Integrations.ChatGPTWeb.Enabled = false }, want: chatgptweb.StateDisabled},
		{name: "browser unavailable", detect: browser.Capability{State: browser.StateUnavailable, Enabled: true, Reason: "not found"}, want: chatgptweb.StateBrowserUnavailable},
		{name: "needs login", want: chatgptweb.StateNeedsLogin},
		{name: "connector unavailable", mutate: func(cfg *config.Config) { cfg.Tunnel.APIKey = "" }, setup: func() {
			if err := chatgptweb.WriteAuthMarker(root, time.Now()); err != nil {
				t.Fatal(err)
			}
		}, want: chatgptweb.StateConnectorUnavailable},
		{name: "ready", setup: func() {
			if err := chatgptweb.WriteAuthMarker(root, time.Now()); err != nil {
				t.Fatal(err)
			}
		}, want: chatgptweb.StateReady},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_ = chatgptweb.RemoveAuthMarker(root)
			cfg := baseCfg
			if test.mutate != nil {
				test.mutate(&cfg)
			}
			service.LoadConfig = func() (config.Config, error) { return cfg, nil }
			if test.detect.State != "" {
				service.Detect = func(context.Context, browser.Options) browser.Capability { return test.detect }
			} else {
				service.Detect = func(context.Context, browser.Options) browser.Capability { return applicationTestCapability(profile) }
			}
			if test.setup != nil {
				test.setup()
			}
			status, err := service.Status(context.Background())
			if err != nil || status.State != test.want {
				t.Fatalf("status=%#v err=%v want=%q", status, err, test.want)
			}
		})
	}
}

func TestChatGPTWebStatusIsPassive(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	cfg := applicationChatGPTWebConfig()
	cfg.Integrations.Browser.Minimized = true
	service := newApplicationChatGPTWebTestService(root, cfg, profile)
	var calls []browser.Options
	service.Detect = func(_ context.Context, options browser.Options) browser.Capability {
		calls = append(calls, options)
		capability := applicationTestCapability(profile)
		if options.Passive {
			capability.Usable = false
		}
		return capability
	}
	status, err := service.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if status.State != chatgptweb.StateNeedsLogin {
		t.Fatalf("status=%#v", status)
	}
	if len(calls) != 1 || !calls[0].Passive {
		t.Fatalf("status detection options=%#v", calls)
	}
}

func TestChatGPTWebStatusAndBackendReadinessDoNotCreateManagedRuntime(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	if err := chatgptweb.WriteAuthMarker(root, time.Now()); err != nil {
		t.Fatal(err)
	}
	service := newApplicationChatGPTWebTestService(root, applicationChatGPTWebConfig(), profile)
	service.Detect = func(_ context.Context, options browser.Options) browser.Capability {
		if !options.Passive {
			t.Fatalf("readiness detection was active: %#v", options)
		}
		capability := applicationTestCapability(profile)
		capability.Usable = false
		capability.Version = ""
		return capability
	}
	service.NewManager = func(browser.ManagerOptions) (chatGPTBrowserRuntime, error) {
		t.Fatal("status/readiness must not create a managed browser runtime")
		return nil, nil
	}

	status, err := service.Status(context.Background())
	if err != nil || status.State != chatgptweb.StateReady {
		t.Fatalf("status=%#v err=%v", status, err)
	}
	settings, err := service.AgentBackendSettings(context.Background())
	if err != nil || !settings.Available {
		t.Fatalf("settings=%#v err=%v", settings, err)
	}
}

func TestChatGPTWebReconcileRuntimeConfigIsPassive(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	cfg := applicationChatGPTWebConfig()
	cfg.Integrations.Browser.Minimized = true
	service := newApplicationChatGPTWebTestService(root, cfg, profile)
	var calls []browser.Options
	service.Detect = func(_ context.Context, options browser.Options) browser.Capability {
		calls = append(calls, options)
		capability := applicationTestCapability(profile)
		capability.Usable = false
		return capability
	}
	if err := service.ReconcileRuntimeConfig(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 1 || !calls[0].Passive {
		t.Fatalf("reconcile browser detection options=%#v", calls)
	}
}

func TestChatGPTWebBackendAndAgentRuntimeDiscoveryStayPassive(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	if err := chatgptweb.WriteAuthMarker(root, time.Now()); err != nil {
		t.Fatal(err)
	}
	service := newApplicationChatGPTWebTestService(root, applicationChatGPTWebConfig(), profile)
	var calls []browser.Options
	service.Detect = func(_ context.Context, options browser.Options) browser.Capability {
		calls = append(calls, options)
		capability := applicationTestCapability(profile)
		capability.Usable = false
		return capability
	}
	runtime := &fakeChatGPTBrowserRuntime{snapshot: browser.ManagerSnapshot{State: browser.ManagerStopped, MaxTabs: 5}}
	managerCreations := 0
	service.NewManager = func(options browser.ManagerOptions) (chatGPTBrowserRuntime, error) {
		managerCreations++
		if options.MaxTabs != 5 {
			t.Fatalf("manager max tabs=%d want=5", options.MaxTabs)
		}
		return runtime, nil
	}

	settings, err := service.AgentBackendSettings(context.Background())
	if err != nil || !settings.Available {
		t.Fatalf("settings=%#v err=%v", settings, err)
	}
	owned, err := service.AgentBrowserRuntime(context.Background(), 5)
	if err != nil {
		t.Fatal(err)
	}
	if owned != runtime || managerCreations != 1 {
		t.Fatalf("runtime=%T manager creations=%d", owned, managerCreations)
	}
	if len(calls) < 3 {
		t.Fatalf("browser detection calls=%#v", calls)
	}
	for index, options := range calls {
		if !options.Passive {
			t.Fatalf("operational browser detection call %d was active: %#v", index, options)
		}
	}
}

func TestChatGPTWebStatusMalformedMarkerDegradesWithoutLeakingPayload(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	markerPath, _ := chatgptweb.AuthMarkerPath(root)
	if err := os.MkdirAll(filepath.Dir(markerPath), 0700); err != nil {
		t.Fatal(err)
	}
	const secret = "person@example.com bearer-secret"
	if err := os.WriteFile(markerPath, []byte(secret), 0600); err != nil {
		t.Fatal(err)
	}
	service := newApplicationChatGPTWebTestService(root, applicationChatGPTWebConfig(), profile)
	status, err := service.Status(context.Background())
	if err != nil || status.State != chatgptweb.StateDegraded {
		t.Fatalf("status=%#v err=%v", status, err)
	}
	data, _ := json.Marshal(status)
	if strings.Contains(string(data), secret) || strings.Contains(string(data), "person@example.com") {
		t.Fatalf("status leaked malformed marker payload: %s", data)
	}
}

func TestChatGPTWebLoginUsesExactTemporaryChatAndPersistsOnlySafeMarker(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	idleRuntime := &fakeChatGPTBrowserRuntime{snapshot: browser.ManagerSnapshot{State: browser.ManagerRunning, Running: true}}
	verificationRuntime := &fakeChatGPTBrowserRuntime{snapshot: browser.ManagerSnapshot{State: browser.ManagerStopped}}
	testEmail := "mew" + "@" + "example.com"
	probe := &sequenceAuthProbe{evidence: []chatgptweb.AuthEvidence{
		{OriginOK: true, Authenticated: true, Composer: true},
		{
			OriginOK: true, TemporaryChat: true, Authenticated: true, Composer: true,
			Account: chatgptweb.AccountSummary{Name: "Mew", Email: testEmail},
		},
	}}
	cfg := applicationChatGPTWebConfig()
	cfg.Integrations.Browser.Minimized = true
	service := newApplicationChatGPTWebTestService(root, cfg, profile)
	service.OwnedManager = idleRuntime
	var detectOptions []browser.Options
	service.Detect = func(_ context.Context, options browser.Options) browser.Capability {
		detectOptions = append(detectOptions, options)
		capability := applicationTestCapability(profile)
		capability.Usable = false
		return capability
	}
	plainClosed := false
	interactiveCalls := 0
	var interactiveProfile string
	service.RunInteractive = func(_ context.Context, options browser.InteractiveBrowserOptions) error {
		interactiveCalls++
		if !idleRuntime.closedSnapshot() {
			t.Fatal("idle managed runtime was not retired before interactive login")
		}
		probe.mu.Lock()
		probeCalls := probe.index
		probe.mu.Unlock()
		if probeCalls != 0 {
			t.Fatalf("authentication probe ran during interactive login: calls=%d", probeCalls)
		}
		if _, ok, err := chatgptweb.LoadAuthMarker(root); err != nil || ok {
			t.Fatalf("auth marker exists during interactive login: ok=%t err=%v", ok, err)
		}
		if options.URL != chatgptweb.TemporaryChatURL || options.Capability.Profile == nil {
			t.Fatalf("interactive options=%#v", options)
		}
		interactiveProfile = options.Capability.Profile.LocalPath
		plainClosed = true
		return nil
	}
	managerCreations := 0
	service.NewManager = func(options browser.ManagerOptions) (chatGPTBrowserRuntime, error) {
		if !plainClosed {
			t.Fatal("managed verification runtime was created before interactive browser closed")
		}
		if _, ok, err := chatgptweb.LoadAuthMarker(root); err != nil || ok {
			t.Fatalf("auth marker exists before managed verification: ok=%t err=%v", ok, err)
		}
		if options.Capability.Profile == nil || options.Capability.Profile.LocalPath != interactiveProfile {
			t.Fatalf("managed profile=%#v interactive profile=%q", options.Capability.Profile, interactiveProfile)
		}
		if !options.Minimized {
			t.Fatal("managed verification did not honor browser minimized configuration")
		}
		managerCreations++
		return verificationRuntime, nil
	}
	service.Probe = probe
	service.PollInterval = time.Millisecond
	service.LoginTimeout = time.Second
	service.DoctorTimeout = time.Second
	fixed := time.Date(2026, 10, 4, 2, 3, 4, 0, time.UTC)
	service.Now = func() time.Time { return fixed }

	var traceEvents []tracepkg.Event
	ctx := tracepkg.WithObserver(context.Background(), func(event tracepkg.Event) {
		traceEvents = append(traceEvents, event)
	})
	status, err := service.Login(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if status.State != chatgptweb.StateReady || !status.Authenticated {
		t.Fatalf("status=%#v", status)
	}
	account, ok := status.LoginAccount()
	if !ok || account.Name != "Mew" || account.Email != testEmail {
		t.Fatalf("login account=%#v ok=%t", account, ok)
	}
	if interactiveCalls != 1 || managerCreations != 1 {
		t.Fatalf("login launches plain=%d managed=%d want=1/1", interactiveCalls, managerCreations)
	}
	if len(detectOptions) == 0 {
		t.Fatalf("login detection options=%#v", detectOptions)
	}
	for index, options := range detectOptions {
		if !options.Passive {
			t.Fatalf("login browser detection call %d was active: %#v", index, options)
		}
	}
	navigations := verificationRuntime.tab.navigationSnapshot()
	if len(navigations) < 1 {
		t.Fatal("managed verification did not navigate browser tab")
	}
	for _, url := range navigations {
		if url != chatgptweb.TemporaryChatURL {
			t.Fatalf("login navigated unexpected URL %q", url)
		}
	}
	marker, ok, err := chatgptweb.LoadAuthMarker(root)
	if err != nil || !ok || !marker.VerifiedAt.Equal(fixed) {
		t.Fatalf("marker=%#v ok=%t err=%v", marker, ok, err)
	}
	if !verificationRuntime.closed {
		t.Fatal("one-shot verification browser manager was not closed")
	}
	persistedStatus, err := service.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if persistedAccount, ok := persistedStatus.LoginAccount(); ok {
		t.Fatalf("ordinary status retained ephemeral account=%#v", persistedAccount)
	}
	gotTrace := chatGPTAuthTraceNames(traceEvents)
	wantTrace := []string{
		"chatgpt.auth.profile.prepare.started",
		"chatgpt.auth.profile.prepare.completed",
		"chatgpt.auth.interactive.started",
		"chatgpt.auth.interactive.completed",
		"chatgpt.auth.verification.runtime.started",
		"chatgpt.auth.verification.runtime.completed",
		"chatgpt.auth.verification.poll.started",
		"chatgpt.auth.verification.poll.completed",
		"chatgpt.auth.marker.persist.started",
		"chatgpt.auth.marker.persist.completed",
	}
	if strings.Join(gotTrace, ",") != strings.Join(wantTrace, ",") {
		t.Fatalf("auth trace=%v want=%v", gotTrace, wantTrace)
	}
	encodedTrace, err := json.Marshal(traceEvents)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encodedTrace), testEmail) || strings.Contains(string(encodedTrace), "Mew") {
		t.Fatalf("auth trace leaked account identity: %s", encodedTrace)
	}
	encodedStatus, err := json.Marshal(persistedStatus)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encodedStatus), testEmail) || strings.Contains(string(encodedStatus), "Mew") {
		t.Fatalf("ordinary status serialized ephemeral login account: %s", encodedStatus)
	}
}

func TestChatGPTWebLoginRejectsActiveAgentBeforeInteractiveLaunch(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	activeRuntime := &fakeChatGPTBrowserRuntime{
		snapshot: browser.ManagerSnapshot{State: browser.ManagerRunning, Running: true, ActiveLeases: 1},
	}
	service := newApplicationChatGPTWebTestService(root, applicationChatGPTWebConfig(), profile)
	service.OwnedManager = activeRuntime
	interactiveCalls := 0
	service.RunInteractive = func(context.Context, browser.InteractiveBrowserOptions) error {
		interactiveCalls++
		return nil
	}
	var traceEvents []tracepkg.Event
	ctx := tracepkg.WithObserver(context.Background(), func(event tracepkg.Event) {
		traceEvents = append(traceEvents, event)
	})
	status, err := service.Login(ctx)
	if err == nil || !strings.Contains(err.Error(), "exclusive browser profile access") {
		t.Fatalf("status=%#v err=%v", status, err)
	}
	if interactiveCalls != 0 {
		t.Fatalf("interactive login calls=%d want=0", interactiveCalls)
	}
	if activeRuntime.closedSnapshot() {
		t.Fatal("login closed runtime with active agent leases")
	}
}

func TestChatGPTWebPrepareInteractiveLoginLockedRetiresIdleManagedRuntime(t *testing.T) {
	idleRuntime := &fakeChatGPTBrowserRuntime{snapshot: browser.ManagerSnapshot{
		State: browser.ManagerRunning, Running: true, ActiveLeases: 0, MaxTabs: 5,
	}}
	service := NewChatGPTWebService()
	service.OwnedManager = idleRuntime
	service.ownedRuntimeIdentity = chatGPTBrowserRuntimeIdentity{Minimized: true, ProfilePath: "/owned/profile"}
	service.runtimePendingReason = "pending runtime configuration"

	if err := service.prepareInteractiveLoginLocked(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !idleRuntime.closedSnapshot() {
		t.Fatal("idle managed runtime was not retired before interactive login")
	}
	if service.OwnedManager != nil || service.ownedRuntimeIdentity != (chatGPTBrowserRuntimeIdentity{}) || service.runtimePendingReason != "" {
		t.Fatalf("interactive-login preparation retained managed runtime state: manager=%#v identity=%#v reason=%q", service.OwnedManager, service.ownedRuntimeIdentity, service.runtimePendingReason)
	}
}

func TestChatGPTWebPrepareInteractiveLoginLockedRejectsActiveManagedRuntime(t *testing.T) {
	activeRuntime := &fakeChatGPTBrowserRuntime{snapshot: browser.ManagerSnapshot{
		State: browser.ManagerRunning, Running: true, ActiveLeases: 1, MaxTabs: 5,
	}}
	service := NewChatGPTWebService()
	service.OwnedManager = activeRuntime
	service.ownedRuntimeIdentity = chatGPTBrowserRuntimeIdentity{Minimized: true, ProfilePath: "/owned/profile"}

	err := service.prepareInteractiveLoginLocked(context.Background())
	if err == nil || !strings.Contains(err.Error(), "exclusive browser profile access") {
		t.Fatalf("prepare interactive login err=%v", err)
	}
	if activeRuntime.closedSnapshot() || service.OwnedManager == nil {
		t.Fatal("interactive-login preparation closed a runtime with active agent leases")
	}
}

func TestChatGPTWebPrepareDesktopLoginSerializesBrowserOwnerAndRefusesActiveLeases(t *testing.T) {
	idle := &fakeChatGPTBrowserRuntime{snapshot: browser.ManagerSnapshot{State: browser.ManagerRunning, Running: true}}
	service := NewChatGPTWebService()
	service.OwnedManager = idle
	service.browserMu.Lock()
	result := make(chan error, 1)
	go func() { result <- service.PrepareDesktopLogin(context.Background()) }()
	select {
	case err := <-result:
		service.browserMu.Unlock()
		t.Fatalf("profile retirement bypassed browser owner lock: %v", err)
	case <-time.After(20 * time.Millisecond):
	}
	if idle.closedSnapshot() {
		service.browserMu.Unlock()
		t.Fatal("old profile closed while another browser operation held its lock")
	}
	// A lease acquired while the browser owner holds its lock must prevent
	// retirement when the queued Desktop login finally enters that lane.
	idle.mu.Lock()
	idle.snapshot.ActiveLeases = 1
	idle.mu.Unlock()
	service.browserMu.Unlock()
	select {
	case err := <-result:
		if err == nil || !strings.Contains(err.Error(), "exclusive browser profile access") {
			t.Fatalf("active lease was ignored by Desktop login preparation: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("Desktop login preparation failed to release owner lock")
	}
	if idle.closedSnapshot() {
		t.Fatal("active browser was closed")
	}
	idle.mu.Lock()
	idle.snapshot.ActiveLeases = 0
	idle.mu.Unlock()
	if err := service.PrepareDesktopLogin(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !idle.closedSnapshot() || service.OwnedManager != nil {
		t.Fatal("idle browser did not retire through owner")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := service.PrepareDesktopLogin(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled login preparation succeeded: %v", err)
	}
}

func TestChatGPTWebLoginFailedManagedVerificationLeavesMarkerAbsent(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	if err := chatgptweb.WriteAuthMarker(root, time.Now()); err != nil {
		t.Fatal(err)
	}
	runtime := &fakeChatGPTBrowserRuntime{snapshot: browser.ManagerSnapshot{State: browser.ManagerStopped}}
	service := newApplicationChatGPTWebTestService(root, applicationChatGPTWebConfig(), profile)
	service.RunInteractive = func(context.Context, browser.InteractiveBrowserOptions) error {
		if _, ok, err := chatgptweb.LoadAuthMarker(root); err != nil || ok {
			t.Fatalf("stale auth marker was not cleared before interactive login: ok=%t err=%v", ok, err)
		}
		return nil
	}
	service.NewManager = func(browser.ManagerOptions) (chatGPTBrowserRuntime, error) { return runtime, nil }
	service.Probe = &sequenceAuthProbe{evidence: []chatgptweb.AuthEvidence{{OriginOK: true, TemporaryChat: true}}}
	service.PollInterval = time.Millisecond
	service.DoctorTimeout = 5 * time.Millisecond

	var traceEvents []tracepkg.Event
	ctx := tracepkg.WithObserver(context.Background(), func(event tracepkg.Event) {
		traceEvents = append(traceEvents, event)
	})
	status, err := service.Login(ctx)
	if err == nil || status.State != chatgptweb.StateNeedsLogin || status.Authenticated {
		t.Fatalf("status=%#v err=%v", status, err)
	}
	if !strings.Contains(status.Reason, "rerun login") {
		t.Fatalf("non-actionable failure reason=%q", status.Reason)
	}
	if _, ok, markerErr := chatgptweb.LoadAuthMarker(root); markerErr != nil || ok {
		t.Fatalf("failed verification persisted auth marker: ok=%t err=%v", ok, markerErr)
	}
	if !runtime.closedSnapshot() {
		t.Fatal("failed one-shot verification runtime was not closed")
	}
	names := chatGPTAuthTraceNames(traceEvents)
	if !applicationStringContains(names, "chatgpt.auth.verification.poll.failed") {
		t.Fatalf("verification failure trace missing: %v", names)
	}
	if applicationStringContains(names, "chatgpt.auth.marker.persist.started") {
		t.Fatalf("failed verification reached auth marker persistence: %v", names)
	}
}

func chatGPTAuthTraceNames(events []tracepkg.Event) []string {
	names := make([]string, 0, len(events))
	for _, event := range events {
		if strings.HasPrefix(event.Name, "chatgpt.auth.") {
			names = append(names, event.Name)
		}
	}
	return names
}

func applicationStringContains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

func TestChatGPTWebLoginManagedHandoffFailureReturnsDegradedWithoutMarker(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	service := newApplicationChatGPTWebTestService(root, applicationChatGPTWebConfig(), profile)
	service.RunInteractive = func(context.Context, browser.InteractiveBrowserOptions) error { return nil }
	service.NewManager = func(browser.ManagerOptions) (chatGPTBrowserRuntime, error) {
		return nil, errors.New("managed browser unavailable")
	}

	status, err := service.Login(context.Background())
	if err == nil || status.State != chatgptweb.StateDegraded || status.Authenticated {
		t.Fatalf("status=%#v err=%v", status, err)
	}
	if !strings.Contains(status.Reason, "verification could not start") {
		t.Fatalf("handoff reason=%q", status.Reason)
	}
	if _, ok, markerErr := chatgptweb.LoadAuthMarker(root); markerErr != nil || ok {
		t.Fatalf("failed handoff persisted auth marker: ok=%t err=%v", ok, markerErr)
	}
}

func TestChatGPTWebDoctorLiveVerificationReturnsOnlyReadiness(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	if err := chatgptweb.WriteAuthMarker(root, time.Now()); err != nil {
		t.Fatal(err)
	}
	runtime := &fakeChatGPTBrowserRuntime{}
	service := newApplicationChatGPTWebTestService(root, applicationChatGPTWebConfig(), profile)
	var detectOptions []browser.Options
	service.Detect = func(_ context.Context, options browser.Options) browser.Capability {
		detectOptions = append(detectOptions, options)
		return applicationTestCapability(profile)
	}
	managerCreations := 0
	service.NewManager = func(browser.ManagerOptions) (chatGPTBrowserRuntime, error) {
		managerCreations++
		return runtime, nil
	}
	testEmail := "doctor" + "@" + "example.com"
	service.Probe = &sequenceAuthProbe{evidence: []chatgptweb.AuthEvidence{{
		OriginOK: true, TemporaryChat: true, Authenticated: true, Composer: true,
		Account: chatgptweb.AccountSummary{Name: "Doctor User", Email: testEmail},
	}}}
	service.PollInterval = time.Millisecond
	service.DoctorTimeout = time.Second

	result, err := service.Doctor(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !result.LiveVerified || result.Status.State != chatgptweb.StateReady {
		t.Fatalf("doctor=%#v", result)
	}
	if len(detectOptions) != 1 {
		t.Fatalf("doctor browser detection calls=%d want=1", len(detectOptions))
	}
	for index, options := range detectOptions {
		if !options.Passive {
			t.Fatalf("doctor browser detection call %d was active: %#v", index, options)
		}
	}
	if managerCreations != 1 {
		t.Fatalf("doctor managed runtime creations=%d want=1", managerCreations)
	}
	runtime.mu.Lock()
	acquired := append([]string(nil), runtime.acquired...)
	released := append([]string(nil), runtime.released...)
	tab := runtime.tab
	runtime.mu.Unlock()
	if len(acquired) != 1 || acquired[0] != chatGPTWebDoctorLease {
		t.Fatalf("doctor acquired leases=%#v", acquired)
	}
	if len(released) != 1 || released[0] != chatGPTWebDoctorLease {
		t.Fatalf("doctor released leases=%#v", released)
	}
	if tab == nil {
		t.Fatal("doctor did not create a managed browser tab")
	}
	if navigations := tab.navigationSnapshot(); len(navigations) != 1 || navigations[0] != chatgptweb.TemporaryChatURL {
		t.Fatalf("doctor navigations=%#v", navigations)
	}
	encoded, _ := json.Marshal(result)
	for _, forbidden := range []string{"cookie", "bearer", "access_token", "person@example.com", strings.ToLower(testEmail), "doctor user"} {
		if strings.Contains(strings.ToLower(string(encoded)), forbidden) {
			t.Fatalf("doctor leaked forbidden auth material %q: %s", forbidden, encoded)
		}
	}
}

func TestChatGPTWebLogoutDeletesOnlyCodeMCPOwnedProfile(t *testing.T) {
	root := t.TempDir()
	owned := applicationTestProfile(root)
	if err := browser.PrepareProfile(owned); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(owned.LocalPath, "auth-state"), []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	ordinary := filepath.Join(root, "google-chrome", "Default")
	if err := os.MkdirAll(ordinary, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ordinary, "marker"), []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := chatgptweb.WriteAuthMarker(root, time.Now()); err != nil {
		t.Fatal(err)
	}

	service := newApplicationChatGPTWebTestService(root, applicationChatGPTWebConfig(), owned)
	service.ResolveOwnedProfiles = func(context.Context, browser.OwnedProfileOptions) ([]browser.ProfileRef, error) {
		return []browser.ProfileRef{owned}, nil
	}
	status, err := service.Logout(context.Background(), false)
	if err != nil {
		t.Fatal(err)
	}
	if status.State != chatgptweb.StateNeedsLogin {
		t.Fatalf("status=%#v", status)
	}
	if _, err := os.Stat(owned.LocalPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("owned profile still exists: %v", err)
	}
	if _, err := os.Stat(filepath.Join(ordinary, "marker")); err != nil {
		t.Fatalf("ordinary browser profile changed: %v", err)
	}
	if _, ok, err := chatgptweb.LoadAuthMarker(root); err != nil || ok {
		t.Fatalf("auth marker remains ok=%t err=%v", ok, err)
	}
}

func TestChatGPTWebLogoutRejectsActiveOwnedBrowserWithoutForce(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	runtime := &fakeChatGPTBrowserRuntime{snapshot: browser.ManagerSnapshot{State: browser.ManagerRunning, Running: true, ActiveLeases: 1}}
	service := newApplicationChatGPTWebTestService(root, applicationChatGPTWebConfig(), profile)
	service.OwnedManager = runtime
	service.ResolveOwnedProfiles = func(context.Context, browser.OwnedProfileOptions) ([]browser.ProfileRef, error) {
		return []browser.ProfileRef{profile}, nil
	}
	if _, err := service.Logout(context.Background(), false); err == nil || !strings.Contains(err.Error(), "active agent tabs") {
		t.Fatalf("logout error=%v", err)
	}
	if runtime.closed {
		t.Fatal("non-force logout closed active browser manager")
	}
}

func TestChatGPTWebLoginAndLogoutRespectExternalProfileOwner(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	lock, ok, err := browser.TryAcquireProfile(profile)
	if err != nil || !ok {
		t.Fatalf("profile lock ok=%t err=%v", ok, err)
	}
	defer lock.Release()

	service := newApplicationChatGPTWebTestService(root, applicationChatGPTWebConfig(), profile)
	if _, err := service.Login(context.Background()); !errors.Is(err, browser.ErrProfileBusy) {
		t.Fatalf("login error=%v want profile busy", err)
	}
	service.ResolveOwnedProfiles = func(context.Context, browser.OwnedProfileOptions) ([]browser.ProfileRef, error) {
		return []browser.ProfileRef{profile}, nil
	}
	if _, err := service.Logout(context.Background(), true); !errors.Is(err, browser.ErrProfileBusy) {
		t.Fatalf("logout error=%v want profile busy", err)
	}
}

func TestChatGPTWebForceLogoutDropsClosedOwnedManager(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	runtime := &fakeChatGPTBrowserRuntime{}
	service := newApplicationChatGPTWebTestService(root, applicationChatGPTWebConfig(), profile)
	service.OwnedManager = runtime
	service.ResolveOwnedProfiles = func(context.Context, browser.OwnedProfileOptions) ([]browser.ProfileRef, error) {
		return []browser.ProfileRef{profile}, nil
	}
	if _, err := service.Logout(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	if service.OwnedManager != nil || !runtime.closed {
		t.Fatalf("owned manager retained=%t runtime closed=%t", service.OwnedManager != nil, runtime.closed)
	}
}

func TestBrowserAndChatGPTWebOperationsAreBound(t *testing.T) {
	dispatcher := NewDispatcher()
	if err := BindBrowserIntegrationOperations(dispatcher, &BrowserIntegrationService{}); err != nil {
		t.Fatal(err)
	}
	if err := BindChatGPTWebOperations(dispatcher, &ChatGPTWebService{}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{
		capability.IntegrationBrowserStatus,
		capability.IntegrationBrowserDoctor,
		capability.IntegrationChatGPTWebStatus,
		capability.IntegrationChatGPTWebLogin,
		capability.IntegrationChatGPTWebLogout,
		capability.IntegrationChatGPTWebDoctor,
	} {
		if dispatcher.handlers[id] == nil {
			t.Fatalf("operation %s is not bound", id)
		}
	}
}

func TestChatGPTWebReconcileDefersProfileChangeWhileAgentLeaseActive(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	if err := chatgptweb.WriteAuthMarker(root, time.Now()); err != nil {
		t.Fatal(err)
	}
	cfg := applicationChatGPTWebConfig()
	cfg.Integrations.Browser.Path = "/usr/bin/chromium"
	service := NewChatGPTWebService()
	service.Root = func() string { return root }
	service.LoadConfig = func() (config.Config, error) { return cfg, nil }
	service.Detect = func(context.Context, browser.Options) browser.Capability {
		return applicationTestCapabilityWithExecutable(profile, cfg.Integrations.Browser.Path)
	}
	var runtimes []*fakeChatGPTBrowserRuntime
	service.NewManager = func(options browser.ManagerOptions) (chatGPTBrowserRuntime, error) {
		runtime := &fakeChatGPTBrowserRuntime{snapshot: browser.ManagerSnapshot{State: browser.ManagerStopped, MaxTabs: options.MaxTabs}}
		runtimes = append(runtimes, runtime)
		return runtime, nil
	}
	runtime, err := service.AgentBrowserRuntime(context.Background(), 5)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runtime.Acquire(context.Background(), "agent-active"); err != nil {
		t.Fatal(err)
	}
	cfg.Integrations.Browser.Path = "/opt/chromium-next"
	if err := service.ReconcileRuntimeConfig(context.Background()); err != nil {
		t.Fatal(err)
	}
	if runtimes[0].closedSnapshot() {
		t.Fatal("profile-affecting reload closed browser with active agent lease")
	}
	status, err := service.Status(context.Background())
	if err != nil || !status.RuntimePending {
		t.Fatalf("pending status=%#v err=%v", status, err)
	}
	settings, err := service.AgentBackendSettings(context.Background())
	if err != nil || settings.Available {
		t.Fatalf("pending settings=%#v err=%v", settings, err)
	}
	if err := runtime.Release(context.Background(), "agent-active"); err != nil {
		t.Fatal(err)
	}
	if err := service.ReconcileRuntimeConfig(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !runtimes[0].closedSnapshot() {
		t.Fatal("idle stale browser runtime was not retired")
	}
	if _, err := service.AgentBrowserRuntime(context.Background(), 5); err != nil {
		t.Fatal(err)
	}
	if len(runtimes) != 2 {
		t.Fatalf("runtime creations=%d want=2", len(runtimes))
	}
}

func TestChatGPTWebManagedRuntimeHonorsMinimizedAndDefersModeChange(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	if err := chatgptweb.WriteAuthMarker(root, time.Now()); err != nil {
		t.Fatal(err)
	}
	cfg := applicationChatGPTWebConfig()
	cfg.Integrations.Browser.Minimized = true
	service := NewChatGPTWebService()
	service.Root = func() string { return root }
	service.LoadConfig = func() (config.Config, error) { return cfg, nil }
	service.Detect = func(context.Context, browser.Options) browser.Capability { return applicationTestCapability(profile) }
	var managerOptions []browser.ManagerOptions
	var runtimes []*fakeChatGPTBrowserRuntime
	service.NewManager = func(options browser.ManagerOptions) (chatGPTBrowserRuntime, error) {
		managerOptions = append(managerOptions, options)
		runtime := &fakeChatGPTBrowserRuntime{snapshot: browser.ManagerSnapshot{State: browser.ManagerStopped, MaxTabs: options.MaxTabs}}
		runtimes = append(runtimes, runtime)
		return runtime, nil
	}

	runtime, err := service.AgentBrowserRuntime(context.Background(), 5)
	if err != nil {
		t.Fatal(err)
	}
	if len(managerOptions) != 1 || !managerOptions[0].Minimized {
		t.Fatalf("initial managed runtime options=%#v", managerOptions)
	}
	if _, err := runtime.Acquire(context.Background(), "agent-active"); err != nil {
		t.Fatal(err)
	}
	cfg.Integrations.Browser.Minimized = false
	if err := service.ReconcileRuntimeConfig(context.Background()); err != nil {
		t.Fatal(err)
	}
	status, err := service.Status(context.Background())
	if err != nil || !status.RuntimePending || !strings.Contains(status.Reason, "runtime configuration") {
		t.Fatalf("minimized mode change status=%#v err=%v", status, err)
	}
	if runtimes[0].closedSnapshot() {
		t.Fatal("minimized mode change closed runtime with active agent")
	}
	if err := runtime.Release(context.Background(), "agent-active"); err != nil {
		t.Fatal(err)
	}
	if err := service.ReconcileRuntimeConfig(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !runtimes[0].closedSnapshot() {
		t.Fatal("idle runtime was not retired after minimized mode change")
	}
	if _, err := service.AgentBrowserRuntime(context.Background(), 5); err != nil {
		t.Fatal(err)
	}
	if len(managerOptions) != 2 || managerOptions[1].Minimized {
		t.Fatalf("replacement managed runtime options=%#v", managerOptions)
	}
}

func TestChatGPTWebReconcileCapacityReductionKeepsExistingAgents(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	if err := chatgptweb.WriteAuthMarker(root, time.Now()); err != nil {
		t.Fatal(err)
	}
	cfg := applicationChatGPTWebConfig()
	service := NewChatGPTWebService()
	service.Root = func() string { return root }
	service.LoadConfig = func() (config.Config, error) { return cfg, nil }
	service.Detect = func(context.Context, browser.Options) browser.Capability { return applicationTestCapability(profile) }
	runtime := &fakeChatGPTBrowserRuntime{snapshot: browser.ManagerSnapshot{State: browser.ManagerStopped, MaxTabs: 5}}
	service.NewManager = func(browser.ManagerOptions) (chatGPTBrowserRuntime, error) { return runtime, nil }
	owned, err := service.AgentBrowserRuntime(context.Background(), 5)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"a", "b", "c"} {
		if _, err := owned.Acquire(context.Background(), id); err != nil {
			t.Fatal(err)
		}
	}
	cfg.Agent.MaxParallel = 2
	if err := service.ReconcileRuntimeConfig(context.Background()); err != nil {
		t.Fatal(err)
	}
	if runtime.closedSnapshot() || runtime.Snapshot().ActiveLeases != 3 {
		t.Fatalf("capacity reduction disrupted live runtime: %#v", runtime.Snapshot())
	}
	settings, err := service.AgentBackendSettings(context.Background())
	if err != nil || !settings.Available || settings.MaxAgents != 2 {
		t.Fatalf("reduced settings=%#v err=%v", settings, err)
	}
}

func TestChatGPTWebDisableBlocksNewSpawnsWithoutKillingExistingAgents(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	if err := chatgptweb.WriteAuthMarker(root, time.Now()); err != nil {
		t.Fatal(err)
	}
	cfg := applicationChatGPTWebConfig()
	service := NewChatGPTWebService()
	service.Root = func() string { return root }
	service.LoadConfig = func() (config.Config, error) { return cfg, nil }
	service.Detect = func(context.Context, browser.Options) browser.Capability { return applicationTestCapability(profile) }
	runtime := &fakeChatGPTBrowserRuntime{snapshot: browser.ManagerSnapshot{State: browser.ManagerStopped, MaxTabs: 5}}
	service.NewManager = func(browser.ManagerOptions) (chatGPTBrowserRuntime, error) { return runtime, nil }
	owned, err := service.AgentBrowserRuntime(context.Background(), 5)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := owned.Acquire(context.Background(), "existing"); err != nil {
		t.Fatal(err)
	}
	cfg.Integrations.ChatGPTWeb.Enabled = false
	if err := service.ReconcileRuntimeConfig(context.Background()); err != nil {
		t.Fatal(err)
	}
	if runtime.closedSnapshot() || runtime.Snapshot().ActiveLeases != 1 {
		t.Fatalf("disable killed existing agent runtime: %#v", runtime.Snapshot())
	}
	settings, err := service.AgentBackendSettings(context.Background())
	if err != nil || settings.Available {
		t.Fatalf("disabled settings=%#v err=%v", settings, err)
	}
}

func TestChatGPTWebStatusPrefersReadyDesktopProfileAndAgentRuntime(t *testing.T) {
	root := t.TempDir()
	cfg := applicationChatGPTWebConfig()
	service := NewChatGPTWebService()
	service.Root = func() string { return root }
	service.LoadConfig = func() (config.Config, error) { return cfg, nil }
	service.Detect = func(context.Context, browser.Options) browser.Capability {
		return browser.Capability{State: browser.StateUnavailable, Enabled: true, Reason: "native browser absent"}
	}
	desktop := newFakeDesktopChatGPTRuntime(chatgptweb.DesktopProfileStatus{
		Available: true, Engine: "webview2", ProfileID: "profile_0123456789abcdef", Ready: true, Capacity: 4,
	})
	service.SetDesktopRuntime(desktop)

	status, err := service.Status(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if status.State != chatgptweb.StateReady || status.SurfaceProvider != chatgptweb.SurfaceProviderDesktop || !status.Authenticated ||
		!status.DesktopHostAvailable || !status.DesktopProfileReady || status.DesktopProfileID != "profile_0123456789abcdef" || status.DesktopEngine != "webview2" || status.DesktopCapacity != 4 {
		t.Fatalf("status=%#v", status)
	}
	runtime, err := service.AgentBrowserRuntime(t.Context(), cfg.Agent.MaxParallel)
	if err != nil {
		t.Fatal(err)
	}
	if runtime != desktop {
		t.Fatalf("runtime=%T want desktop runtime", runtime)
	}
}

func TestChatGPTWebStatusDoesNotFallbackToAuthenticatedBrowserWhenDesktopNeedsLogin(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := browser.PrepareProfile(profile); err != nil {
		t.Fatal(err)
	}
	if err := chatgptweb.WriteAuthMarker(root, time.Now()); err != nil {
		t.Fatal(err)
	}
	cfg := applicationChatGPTWebConfig()
	service := newApplicationChatGPTWebTestService(root, cfg, profile)
	service.SetDesktopRuntime(newFakeDesktopChatGPTRuntime(chatgptweb.DesktopProfileStatus{
		Available: true, Engine: "webview2", ProfileID: "profile_0123456789abcdef", Ready: false, Capacity: 4,
	}))

	status, err := service.Status(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if status.State != chatgptweb.StateNeedsLogin || status.SurfaceProvider != chatgptweb.SurfaceProviderDesktop || status.Authenticated || !status.DesktopHostAvailable || status.DesktopProfileReady {
		t.Fatalf("desktop login status=%#v", status)
	}
	settings, err := service.AgentBackendSettings(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if settings.Available {
		t.Fatalf("unready desktop host must not enable browser-backed agents: %#v", settings)
	}
	if _, err := service.AgentBrowserRuntime(t.Context(), cfg.Agent.MaxParallel); err == nil {
		t.Fatal("unready desktop host unexpectedly opened Chromium")
	}
}

func TestChatGPTWebAgentRuntimePrefersDesktopHostAttachingDuringBrowserProbe(t *testing.T) {
	for _, ready := range []bool{false, true} {
		t.Run(fmt.Sprintf("desktop_ready_%t", ready), func(t *testing.T) {
			root := t.TempDir()
			profile := applicationTestProfile(root)
			if err := browser.PrepareProfile(profile); err != nil {
				t.Fatal(err)
			}
			if err := chatgptweb.WriteAuthMarker(root, time.Now()); err != nil {
				t.Fatal(err)
			}
			cfg := applicationChatGPTWebConfig()
			service := newApplicationChatGPTWebTestService(root, cfg, profile)
			desktop := newFakeDesktopChatGPTRuntime(chatgptweb.DesktopProfileStatus{Capacity: 3})
			service.SetDesktopRuntime(desktop)
			probes := 0
			service.Detect = func(context.Context, browser.Options) browser.Capability {
				probes++
				if probes == 2 {
					desktop.mu.Lock()
					desktop.profile.Available = true
					desktop.profile.Ready = ready
					desktop.mu.Unlock()
				}
				return applicationTestCapability(profile)
			}
			service.NewManager = func(browser.ManagerOptions) (chatGPTBrowserRuntime, error) {
				t.Fatal("Chromium manager was created while Desktop host was attaching")
				return nil, errors.New("unreachable")
			}
			runtime, err := service.AgentBrowserRuntime(t.Context(), cfg.Agent.MaxParallel)
			if ready {
				if err != nil || runtime != desktop {
					t.Fatalf("runtime=%T, err=%v; want Desktop runtime", runtime, err)
				}
			} else if err == nil || !strings.Contains(err.Error(), "needs login") {
				t.Fatalf("unready Desktop host should prevent Chromium fallback, got %v", err)
			}
		})
	}
}

func TestChatGPTWebStatusUsesDesktopNeedsLoginWhenNativeBrowserUnavailable(t *testing.T) {
	root := t.TempDir()
	cfg := applicationChatGPTWebConfig()
	service := NewChatGPTWebService()
	service.Root = func() string { return root }
	service.LoadConfig = func() (config.Config, error) { return cfg, nil }
	service.Detect = func(context.Context, browser.Options) browser.Capability {
		return browser.Capability{State: browser.StateUnavailable, Enabled: true, Reason: "native browser absent"}
	}
	service.SetDesktopRuntime(newFakeDesktopChatGPTRuntime(chatgptweb.DesktopProfileStatus{
		Available: true, Engine: "webview2", ProfileID: "profile_0123456789abcdef", Ready: false, Capacity: 4,
	}))

	status, err := service.Status(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if status.State != chatgptweb.StateNeedsLogin || status.SurfaceProvider != chatgptweb.SurfaceProviderDesktop || status.Authenticated || status.DesktopProfileReady {
		t.Fatalf("status=%#v", status)
	}
}

func TestChatGPTWebDesktopLoginUsesPrimarySurfaceAndDoesNotPersistNativeAuthMarker(t *testing.T) {
	root := t.TempDir()
	cfg := applicationChatGPTWebConfig()
	service := NewChatGPTWebService()
	service.Root = func() string { return root }
	service.LoadConfig = func() (config.Config, error) { return cfg, nil }
	service.Detect = func(context.Context, browser.Options) browser.Capability {
		return browser.Capability{State: browser.StateUnavailable, Enabled: true, Reason: "native browser absent"}
	}
	service.Probe = &sequenceAuthProbe{evidence: []chatgptweb.AuthEvidence{{
		OriginOK: true, TemporaryChat: true, Authenticated: true, Composer: true,
		Account: chatgptweb.AccountSummary{Name: "Desktop User", Email: "desktop@example.test"},
	}}}
	service.LoginTimeout = 50 * time.Millisecond
	service.PollInterval = time.Millisecond
	desktop := newFakeDesktopChatGPTRuntime(chatgptweb.DesktopProfileStatus{
		Available: true, Engine: "webview2", ProfileID: "profile_0123456789abcdef", Ready: false, Capacity: 4,
	})
	service.SetDesktopRuntime(desktop)
	service.desktopLoginInProgress.Store(true)
	pending, pendingErr := service.Status(t.Context())
	if pendingErr != nil || !pending.DesktopLoginInProgress || pending.DesktopProfileReady {
		t.Fatalf("pending Desktop login status=%#v err=%v", pending, pendingErr)
	}
	service.desktopLoginInProgress.Store(false)

	status, err := service.Login(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if status.State != chatgptweb.StateReady || status.SurfaceProvider != chatgptweb.SurfaceProviderDesktop || !status.Authenticated || !status.DesktopProfileReady {
		t.Fatalf("login status=%#v", status)
	}
	prepareCalls, verifyCalls, _ := desktop.calls()
	if prepareCalls != 1 || len(verifyCalls) != 1 || !verifyCalls[0] {
		t.Fatalf("prepare=%d verify=%v", prepareCalls, verifyCalls)
	}
	if navigations := desktop.primary.navigationSnapshot(); len(navigations) != 1 || navigations[0] != chatgptweb.DesktopHomeURL {
		t.Fatalf("primary navigations=%v", navigations)
	}
	if _, exists, err := chatgptweb.LoadAuthMarker(root); err != nil || exists {
		t.Fatalf("native auth marker exists=%v err=%v", exists, err)
	}
	after, afterErr := service.Status(t.Context())
	if afterErr != nil || after.DesktopLoginInProgress {
		t.Fatalf("completed Desktop login still marked in progress: %#v err=%v", after, afterErr)
	}
}

func TestChatGPTWebDesktopLoginAcceptsServerAuthenticatedWorkPage(t *testing.T) {
	root := t.TempDir()
	cfg := applicationChatGPTWebConfig()
	service := NewChatGPTWebService()
	service.Root = func() string { return root }
	service.LoadConfig = func() (config.Config, error) { return cfg, nil }
	service.Detect = func(context.Context, browser.Options) browser.Capability {
		return browser.Capability{State: browser.StateUnavailable, Enabled: true, Reason: "native browser absent"}
	}
	// OAuth may return to the ChatGPT Work/Home interface. Session
	// authentication is independent of Temporary Chat mode.
	service.Probe = &sequenceAuthProbe{evidence: []chatgptweb.AuthEvidence{{
		OriginOK: true, Authenticated: true, Composer: false, TemporaryChat: false,
	}}}
	service.LoginTimeout = 50 * time.Millisecond
	service.PollInterval = time.Millisecond
	desktop := newFakeDesktopChatGPTRuntime(chatgptweb.DesktopProfileStatus{
		Available: true, Engine: "webview2", ProfileID: "profile_0123456789abcdef", Capacity: 4,
	})
	service.SetDesktopRuntime(desktop)
	status, err := service.Login(t.Context())
	if err != nil || !status.Authenticated || !status.DesktopProfileReady {
		t.Fatalf("server-authenticated Work page login status=%#v err=%v", status, err)
	}
	if navigations := desktop.primary.navigationSnapshot(); len(navigations) != 1 {
		t.Fatalf("work page login repeatedly navigated back to Temporary Chat: %v", navigations)
	}
	_, verified, _ := desktop.calls()
	if len(verified) != 1 || !verified[0] {
		t.Fatalf("verified=%v", verified)
	}
}

func TestChatGPTWebDesktopReverificationKeepsActivePrimaryPath(t *testing.T) {
	service := NewChatGPTWebService()
	cfg := applicationChatGPTWebConfig()
	service.LoadConfig = func() (config.Config, error) { return cfg, nil }
	service.Detect = func(context.Context, browser.Options) browser.Capability {
		return browser.Capability{State: browser.StateUnavailable, Enabled: true}
	}
	service.Probe = &sequenceAuthProbe{evidence: []chatgptweb.AuthEvidence{{
		OriginOK: true, Authenticated: true,
	}}}
	service.LoginTimeout = 50 * time.Millisecond
	service.PollInterval = time.Millisecond
	desktop := newFakeDesktopChatGPTRuntime(chatgptweb.DesktopProfileStatus{
		Available: true, Engine: "webview2", ProfileID: "profile_0123456789abcdef",
		Ready: true, PrimaryAttached: true, Capacity: 4,
	})
	desktop.primary.Navigate(t.Context(), "https://chatgpt.com/c/active")
	service.SetDesktopRuntime(desktop)
	if _, err := service.Login(t.Context()); err != nil {
		t.Fatal(err)
	}
	if navigations := desktop.primary.navigationSnapshot(); len(navigations) != 1 || navigations[0] != "https://chatgpt.com/c/active" {
		t.Fatalf("desktop login reset the active primary conversation: %v", navigations)
	}
}

func TestChatGPTWebDesktopLoginRejectsComposerWithoutServerSession(t *testing.T) {
	service := NewChatGPTWebService()
	service.Probe = &sequenceAuthProbe{evidence: []chatgptweb.AuthEvidence{{
		OriginOK: true, Composer: true, Authenticated: false,
	}}}
	service.PollInterval = time.Millisecond
	_, err := service.waitForDesktopLoginAuth(t.Context(), newFakeChatGPTBrowserTab(), 5*time.Millisecond)
	if err == nil {
		t.Fatal("composer without a server-authenticated ChatGPT session was accepted")
	}
}

func TestChatGPTWebDesktopProfileCanMoveBetweenRuntimeTargetsWithoutCredentialTransfer(t *testing.T) {
	root := t.TempDir()
	cfg := applicationChatGPTWebConfig()
	service := NewChatGPTWebService()
	service.Root = func() string { return root }
	service.LoadConfig = func() (config.Config, error) { return cfg, nil }
	service.Detect = func(context.Context, browser.Options) browser.Capability {
		return browser.Capability{State: browser.StateUnavailable, Enabled: true, Reason: "native browser absent"}
	}
	first := newFakeDesktopChatGPTRuntime(chatgptweb.DesktopProfileStatus{
		Available: true, Engine: "webview2", ProfileID: "profile_0123456789abcdef", Ready: true, Capacity: 4,
	})
	second := newFakeDesktopChatGPTRuntime(chatgptweb.DesktopProfileStatus{
		Available: true, Engine: "webview2", ProfileID: "profile_0123456789abcdef", Ready: true, Capacity: 4,
	})
	service.SetDesktopRuntime(first)
	before, err := service.Status(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	service.SetDesktopRuntime(second)
	after, err := service.Status(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if before.SurfaceProvider != chatgptweb.SurfaceProviderDesktop || after.SurfaceProvider != chatgptweb.SurfaceProviderDesktop ||
		before.DesktopProfileID != after.DesktopProfileID || before.DesktopProfileID != "profile_0123456789abcdef" || !before.DesktopProfileReady || !after.DesktopProfileReady {
		t.Fatalf("before=%#v after=%#v", before, after)
	}
	if _, exists, err := chatgptweb.LoadAuthMarker(root); err != nil || exists {
		t.Fatalf("runtime switch created native auth marker exists=%v err=%v", exists, err)
	}
}

func newApplicationChatGPTWebTestService(root string, cfg config.Config, profile browser.ProfileRef) *ChatGPTWebService {
	service := NewChatGPTWebService()
	service.Root = func() string { return root }
	service.LoadConfig = func() (config.Config, error) { return cfg, nil }
	service.Detect = func(context.Context, browser.Options) browser.Capability { return applicationTestCapability(profile) }
	return service
}

func applicationChatGPTWebConfig() config.Config {
	cfg := config.Default()
	cfg.Integrations.Browser.Enabled = true
	cfg.Integrations.ChatGPTWeb.Enabled = true
	cfg.Integrations.ChatGPTWeb.ConnectorName = "CodeMCP"
	cfg.Agent.MaxParallel = 5
	cfg.Tunnel.Enabled = true
	cfg.Tunnel.ID = "tunnel_test"
	cfg.Tunnel.APIKey = "runtime-secret-for-test"
	return cfg
}

func applicationTestProfile(root string) browser.ProfileRef {
	return browser.ProfileRef{
		HostPlatform: "linux",
		Transport:    browser.TransportNative,
		Path:         filepath.Join(root, "browser", "chatgpt"),
		LocalPath:    filepath.Join(root, "browser", "chatgpt"),
		LockPath:     filepath.Join(root, "browser", "chatgpt.lock"),
	}
}

func applicationTestOwnedProfileResolver(root string) ownedBrowserProfileResolver {
	return func(context.Context, browser.OwnedProfileOptions) ([]browser.ProfileRef, error) {
		return []browser.ProfileRef{applicationTestProfile(root)}, nil
	}
}

func applicationTestCapability(profile browser.ProfileRef) browser.Capability {
	return applicationTestCapabilityWithExecutable(profile, "/usr/bin/chromium")
}

func applicationTestCapabilityWithExecutable(profile browser.ProfileRef, executable string) browser.Capability {
	candidate := browser.Candidate{
		Family: browser.FamilyChromium, Executable: executable, LocalExecutable: executable,
		HostPlatform: "linux", Transport: browser.TransportNative, Source: browser.SourceConfigured,
	}
	return browser.Capability{
		State: browser.StateAvailable, Enabled: true, Available: true, Launchable: true, Usable: true,
		Family: browser.FamilyChromium, Executable: candidate.Executable, Version: "Chromium Test",
		HostPlatform: "linux", Transport: browser.TransportNative, Graphical: true,
		ProfileHostPlatform: profile.HostPlatform, Profile: &profile, Candidate: &candidate,
	}
}

func TestChatGPTWebPassiveDesktopProfileDoesNotProbeOrStartBrowser(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	service := NewChatGPTWebService()
	service.Detect = func(context.Context, browser.Options) browser.Capability {
		t.Fatal("passive desktop read called browser detection")
		return browser.Capability{}
	}
	service.Probe = nil
	if profile := service.PassiveDesktopProfile(); profile.Available || profile.Ready {
		t.Fatalf("missing desktop owner was reported ready: %+v", profile)
	}
	service.SetDesktopRuntime(newFakeDesktopChatGPTRuntime(chatgptweb.DesktopProfileStatus{
		Available: true, Ready: false, Capacity: 3, ActiveAgents: 1,
	}))
	profile := service.PassiveDesktopProfile()
	if !profile.Available || profile.Ready || profile.Capacity != 3 || profile.ActiveAgents != 1 {
		t.Fatalf("passive desktop evidence incorrect: %+v", profile)
	}
}
