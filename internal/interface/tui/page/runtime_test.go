package page

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/interface/tui/component"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/statussync"
	managed "go.mewis.me/codemcp/internal/service"
	updatepkg "go.mewis.me/codemcp/internal/update"
)

func TestRuntimePageBuildsSystemRows(t *testing.T) {
	page, err := NewRuntime(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	page.loaded = true
	page.runtime = application.RuntimeOverview{UserService: application.ServiceOverview{Scope: managed.ScopeUser, Supported: true}}
	if runtime.GOOS != "windows" {
		page.runtime.SystemService = application.ServiceOverview{Scope: managed.ScopeSystem, Supported: true}
	}
	page.auth = application.AuthStatus{MCPConfigured: true, MCPLegacyBearer: true}
	page.install = application.InstallationOverview{}
	page.about = application.AboutInfo{Version: "v1.2.3"}
	page.rebuildBrowser("")
	ids := map[string]bool{}
	for _, id := range []string{"runtime", "transport.mcp-http", "service.user", "auth.mcp", "installation", "update", "about"} {
		if !page.browser.SelectID(id) {
			t.Fatalf("row missing: %s", id)
		}
		ids[id] = true
	}
	if runtime.GOOS != "windows" && !page.browser.SelectID("service.system") {
		t.Fatal("system service row missing")
	}
}

func TestRuntimePageShowsCanonicalScopedStatusWithoutGrantingActions(t *testing.T) {
	page, _ := NewRuntime(t.Context())
	page.loaded = true
	page.runtime = application.RuntimeOverview{Running: true, UserService: application.ServiceOverview{Scope: managed.ScopeUser, Supported: true}}
	page.components = []statussync.Target{
		{ID: "runtime", Kind: statussync.KindRuntime, Owner: "app", Phase: statussync.PhaseReady, Health: statussync.HealthHealthy, Ready: true, ObservedAt: time.Now().UTC()},
		{ID: "service:tunnel", Kind: statussync.KindService, Owner: "tunnel.Client", Phase: statussync.PhaseStarting, Health: statussync.HealthDegraded, ObservedAt: time.Now().UTC(), OperationID: "op_verify", OperationStep: "verifying"},
		{ID: "upstream:alpha:beta", Kind: statussync.KindUpstream, Owner: "upstream.Manager", Phase: statussync.PhaseUnknown, Health: statussync.HealthUnknown, ObservedAt: time.Now().UTC()},
	}
	page.rebuildBrowser("")
	for _, id := range []string{"service:tunnel", "upstream:alpha:beta"} {
		if !page.browser.SelectID(id) {
			t.Fatalf("missing canonical target %s", id)
		}
	}
	selected := runtimeComponentItem(page.components[1])
	if !strings.Contains(selected.row.Description, "starting") || !strings.Contains(selected.detail, "verifying") {
		t.Fatalf("read-only status did not show transition: %+v", selected)
	}
	if action := page.runtimeDetailBindings(selected.row); len(action) != 1 || action[0].Desc != "refresh" {
		t.Fatalf("status-only observation granted a restart action: %+v", action)
	}
	if !page.browser.SelectID("service.user") {
		t.Fatal("existing offline user service disappeared")
	}
}

func TestRuntimeRowsUseDescriptiveTitlesAndDescriptions(t *testing.T) {
	page, _ := NewRuntime(t.Context())
	page.runtime = application.RuntimeOverview{Running: true, Status: runtimecontrol.RuntimeStatus{PID: 4242, Managed: true, ServiceScope: "user"}, UserService: application.ServiceOverview{Scope: managed.ScopeUser, Supported: true, Installed: true, Running: true, Backend: "systemd --user", PID: 4242}}
	runtimeRow := page.runtimeRow()
	if runtimeRow.Title != "MCP runtime process" || !strings.Contains(runtimeRow.Description, "running · pid 4242 · managed / user") {
		t.Fatalf("runtime row=%#v", runtimeRow)
	}
	page.runtime.Status.Starting = true
	runtimeItem := page.runtimeItem()
	runtimeRow = runtimeItem.row
	if !strings.Contains(runtimeRow.Description, "starting · pid 4242 · managed / user") || !strings.Contains(runtimeItem.detail, "starting") {
		t.Fatalf("starting runtime item=%#v", runtimeItem)
	}
	if !strings.Contains(page.statusView(80), "STARTING") {
		t.Fatalf("starting runtime summary=%q", page.statusView(80))
	}
	serviceRow := page.serviceRow(page.runtime.UserService)
	if serviceRow.Title != "User managed service" || !strings.Contains(serviceRow.Description, "systemd --user") || !strings.Contains(serviceRow.Description, "pid 4242") {
		t.Fatalf("service row=%#v", serviceRow)
	}
	mcpHTTP := page.mcpHTTPRow()
	if mcpHTTP.Title != "MCP HTTP server" || !strings.Contains(mcpHTTP.Description, "port closed") {
		t.Fatalf("MCP HTTP row=%#v", mcpHTTP)
	}
	mcpAuthItem := page.authItem("mcp")
	mcpAuth := mcpAuthItem.row
	if mcpAuth.Title != "MCP HTTP authentication" || !strings.Contains(mcpAuth.Description, "auth only") || !strings.Contains(mcpAuthItem.detail, "Cloudflare ingress has independent bearer credentials") || !strings.Contains(mcpAuthItem.detail, "Legacy bearer") {
		t.Fatalf("authentication row MCP=%#v", mcpAuth)
	}
}

func TestRuntimeMCPHTTPRowDistinguishesConfigFromLiveListener(t *testing.T) {
	page, _ := NewRuntime(t.Context())
	page.runtime = application.RuntimeOverview{Running: true, MCPHTTPEnabled: false, MCPHTTPPort: 37421, TunnelEnabled: true, Status: runtimecontrol.RuntimeStatus{ServerEnabled: true, ServerPort: 37421}}
	item := page.mcpHTTPItem()
	row := item.row
	if !strings.Contains(row.Description, "disabled · listening · reload required") || !strings.Contains(item.detail, "http://127.0.0.1:37421/mcp") || !strings.Contains(item.detail, "OpenAI tunnel") || !strings.Contains(item.detail, "independent") || strings.Contains(item.detail, "must remain enabled") {
		t.Fatalf("MCP HTTP mismatch item=%#v", item)
	}
	page.runtime.Status.ServerEnabled = false
	item = page.mcpHTTPItem()
	row = item.row
	if !strings.Contains(row.Description, "disabled · port closed") || strings.Contains(item.detail, "http://127.0.0.1:37421/mcp") {
		t.Fatalf("MCP HTTP disabled item=%#v", item)
	}
}

func TestRuntimeTransportAuthAndPublicEndpointsStayIndependentAndRedacted(t *testing.T) {
	page, _ := NewRuntime(t.Context())
	page.auth = application.AuthStatus{MCPEnabled: false, MCPConfigured: true, CloudflareEnabled: true, CloudflareConfigured: true, CloudflareLegacyBearer: true, UnauthenticatedLoopback: true}
	page.runtime = application.RuntimeOverview{Running: true, Status: runtimecontrol.RuntimeStatus{
		Lifecycle: "ready", RunID: "run-ready",
		CloudflareQuickURL:   "https://quick.example.com/mcp",
		CloudflareManagedURL: "https://bearer-secret@example.com/mcp?token=secret",
	}}
	items := page.runtimeItems()
	found := false
	for _, item := range items {
		if item.row.ID != "auth.cloudflare" {
			continue
		}
		found = true
		if !strings.Contains(item.detail, "transports.cloudflare.auth.*") || !strings.Contains(item.detail, "Legacy bearer") || strings.Contains(item.detail, "UNAUTHENTICATED LOOPBACK") {
			t.Fatalf("Cloudflare auth mixed with loopback policy: %+v", item)
		}
	}
	if !found {
		t.Fatal("Cloudflare authentication status missing")
	}
	runtime := page.runtimeItem().detail
	if !strings.Contains(runtime, "https://quick.example.com/mcp") || strings.Contains(runtime, "bearer-secret") || strings.Contains(runtime, "token=secret") {
		t.Fatalf("unsafe public endpoint shown: %s", runtime)
	}
	if got := safeRuntimePublicURL("https://managed.example.com/mcp#secret"); got != "" {
		t.Fatalf("fragment-bearing endpoint exposed: %s", got)
	}
	page.runtime.Status.Starting = true
	if strings.Contains(page.runtimeItem().detail, "https://quick.example.com/mcp") {
		t.Fatal("Cloudflare URL advertised during runtime startup")
	}
}

func TestRuntimeMCPHTTPToggleUsesTransportAction(t *testing.T) {
	page, _ := NewRuntimeRoute(t.Context(), "transport.mcp-http")
	page.loaded = true
	page.runtime = application.RuntimeOverview{MCPHTTPEnabled: true, MCPHTTPPort: 37421, TunnelEnabled: true}
	page.rebuildBrowser("")
	detailCommand := func(key tea.KeyPressMsg) SystemCommandMsg {
		t.Helper()
		_, cmd := page.Update(key)
		if cmd == nil {
			t.Fatal("detail action returned no command")
		}
		message := cmd()
		if batch, ok := message.(tea.BatchMsg); ok {
			if len(batch) == 0 || batch[0] == nil {
				t.Fatalf("detail action batch=%#v", batch)
			}
			message = batch[0]()
		}
		value, ok := message.(SystemCommandMsg)
		if !ok {
			t.Fatalf("detail action message=%T", message)
		}
		return value
	}
	message := detailCommand(tea.KeyPressMsg{Code: tea.KeySpace})
	_, cmd := page.Update(message)
	if cmd == nil || page.pending != MCPHTTPDisable || page.overlay != systemOverlayOperation {
		t.Fatalf("disable toggle cmd=%v pending=%q overlay=%d", cmd, page.pending, page.overlay)
	}
	page.closeOverlay()
	page.runtime.MCPHTTPEnabled = false
	page.rebuildBrowser("")
	message = detailCommand(tea.KeyPressMsg{Code: tea.KeySpace})
	_, cmd = page.Update(message)
	if cmd == nil || page.pending != MCPHTTPEnable || page.overlay != systemOverlayOperation {
		t.Fatalf("enable toggle cmd=%v pending=%q overlay=%d", cmd, page.pending, page.overlay)
	}
	page.closeOverlay()
}

func TestRuntimeResourceUsesFullChildDetailPage(t *testing.T) {
	page, err := NewRuntimeRoute(t.Context(), "service.user")
	if err != nil {
		t.Fatal(err)
	}
	page.loaded = true
	page.runtime = application.RuntimeOverview{UserService: application.ServiceOverview{Scope: managed.ScopeUser, Supported: true, Installed: true, Running: true, Backend: "systemd --user", PID: 4242}}
	page.rebuildBrowser("")
	if page.OverlayActive() {
		t.Fatal("runtime detail incorrectly reports overlay active")
	}
	view := ansi.Strip(page.View(110, 28))
	for _, want := range []string{"Scope  user", "systemd --user", "u up", "x restart", "d down", "r refresh"} {
		if !strings.Contains(view, want) {
			t.Fatalf("runtime detail missing %q: %q", want, view)
		}
	}
	if strings.Contains(view, "User managed service") {
		t.Fatalf("runtime child repeated breadcrumb title: %q", view)
	}
	if strings.Contains(view, "╭") {
		t.Fatalf("runtime detail retained modal chrome: %q", view)
	}
	_, cmd := page.Update(tea.KeyPressMsg{Code: 'x', Text: "x"})
	if cmd == nil {
		t.Fatal("restart detail action returned no command")
	}
	message, ok := cmd().(SystemCommandMsg)
	if !ok || message.Command != RuntimeRestartUser {
		t.Fatalf("restart action=%#v", message)
	}
}

func TestRuntimeUnknownResourceRendersUnavailableChild(t *testing.T) {
	page, err := NewRuntimeRoute(t.Context(), "missing")
	if err != nil {
		t.Fatal(err)
	}
	page.loaded = true
	page.rebuildBrowser("")
	view := page.View(90, 20)
	if page.err == nil || !strings.Contains(view, "not found") || strings.Contains(view, "Unavailable") {
		t.Fatalf("unknown runtime detail err=%v view=%q", page.err, view)
	}
}

func TestRuntimeMCPHTTPStoppedTogglePersistsWithOnlyIPCAndStdio(t *testing.T) {
	previous := configformat.RootPath()
	t.Cleanup(func() { _ = configformat.SetRootPath(previous) })
	if err := configformat.SetRootPath(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	cfg := config.Default()
	cfg.HTTP.MCP.Enabled = true
	cfg.HTTP.MCP.Auth.Enabled = false
	cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
	cfg.Tunnel.Enabled, cfg.Tunnel.ID, cfg.Tunnel.APIKey = true, "tunnel_test", "tunnel-key"
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	page, _ := NewRuntime(t.Context())
	page.runtime = application.RuntimeOverview{MCPHTTPEnabled: true, MCPHTTPPort: cfg.HTTP.MCP.Port, TunnelEnabled: true}
	cmd, err := page.openCommand(MCPHTTPDisable)
	if err != nil || cmd == nil {
		t.Fatalf("disable command err=%v cmd=%v", err, cmd)
	}
	msg := cmd()
	batch, ok := msg.(tea.BatchMsg)
	if !ok || len(batch) < 2 {
		t.Fatalf("disable command message=%T", msg)
	}
	var result systemOperationMsg
	for _, next := range batch {
		if next == nil {
			continue
		}
		if value, ok := next().(systemOperationMsg); ok {
			result = value
			break
		}
	}
	if result.err != nil || !strings.Contains(result.notice, "applies on next runtime start") {
		t.Fatalf("disable result=%#v err=%v", result, result.err)
	}
	loaded, err := config.Load()
	if err != nil || loaded.HTTP.MCP.Enabled {
		t.Fatalf("server enabled=%t err=%v", loaded.HTTP.MCP.Enabled, err)
	}
	loaded.Tunnel.Enabled = false
	loaded.HTTP.MCP.Enabled = true
	if err := config.Save(loaded); err != nil {
		t.Fatal(err)
	}
	page.runtime.MCPHTTPEnabled, page.runtime.TunnelEnabled = true, false
	cmd, err = page.openCommand(MCPHTTPDisable)
	if err != nil || cmd == nil {
		t.Fatalf("invariant command err=%v cmd=%v", err, cmd)
	}
	msg = cmd()
	batch, ok = msg.(tea.BatchMsg)
	if !ok {
		t.Fatalf("invariant message=%T", msg)
	}
	result = systemOperationMsg{}
	for _, next := range batch {
		if next == nil {
			continue
		}
		if value, ok := next().(systemOperationMsg); ok {
			result = value
			break
		}
	}
	if result.err != nil || !strings.Contains(result.notice, "disabled") {
		t.Fatalf("offline transport disable result=%#v", result)
	}
	loaded, err = config.Load()
	if err != nil || loaded.HTTP.MCP.Enabled || loaded.Tunnel.Enabled {
		t.Fatalf("network transports not disabled: http=%t tunnel=%t err=%v", loaded.HTTP.MCP.Enabled, loaded.Tunnel.Enabled, err)
	}
}

func TestRuntimeTokenRotationRequiresConfirmAndSecretIsTransient(t *testing.T) {
	page, _ := NewRuntime(t.Context())
	cmd, err := page.openCommand(AuthMCPRotate)
	if err != nil || cmd != nil || page.overlay != systemOverlayConfirm {
		t.Fatalf("rotation did not open confirmation: overlay=%v cmd=%v err=%v", page.overlay, cmd, err)
	}
	if page.confirm.AffirmativeSelected() {
		t.Fatal("token rotation confirmation defaulted affirmative")
	}
	if description := page.confirmDescription(); strings.Contains(description, "stops working immediately") || !strings.Contains(description, "may remain accepted until the runtime reloads") {
		t.Fatalf("misleading rotation confirmation: %q", description)
	}
	page.operationID = 9
	const token = "secret-token-value"
	page.finishOperation(systemOperationMsg{id: 9, command: AuthMCPRotate, token: token})
	if page.overlay != systemOverlaySecret || page.secret != token {
		t.Fatalf("secret overlay missing: overlay=%v secret=%q", page.overlay, page.secret)
	}
	if !strings.Contains(page.View(100, 30), token) {
		t.Fatal("one-time token not shown")
	}
	updated, _ := page.Update(tea.KeyPressMsg{Code: tea.KeyEsc})
	page = updated.(*RuntimePage)
	if page.secret != "" || page.secretKind != "" || page.overlay != systemOverlayNone {
		t.Fatalf("secret survived close: overlay=%v secret=%q kind=%q", page.overlay, page.secret, page.secretKind)
	}
	if strings.Contains(page.notice, token) || strings.Contains(page.View(100, 30), token) {
		t.Fatal("token leaked outside one-time overlay")
	}
}

func TestRuntimeRotationPendingReloadWarningAndModalMouseTargets(t *testing.T) {
	const token = "one-time-rotation-secret"
	for _, test := range []struct {
		name    string
		pending bool
	}{
		{name: "runtime reload pending", pending: true},
		{name: "runtime already synced", pending: false},
	} {
		t.Run(test.name, func(t *testing.T) {
			page, _ := NewRuntime(t.Context())
			page.loaded = true
			page.operationID = 12
			_, cmd := page.Update(systemOperationMsg{
				id: 12, command: AuthMCPRotate, token: token,
				runtimeSyncPending: test.pending, notice: "Token rotation completed",
			})
			if cmd == nil || page.overlay != systemOverlaySecret || page.secret != token || page.secretRuntimeSyncPending != test.pending {
				t.Fatalf("operation result lost: overlay=%d token=%q pending=%t", page.overlay, page.secret, page.secretRuntimeSyncPending)
			}
			page.Update(systemCopyMsg{})
			for _, dimensions := range [][2]int{{100, 30}, {78, 24}} {
				width, height := dimensions[0], dimensions[1]
				view := strings.Join(strings.Fields(ansi.Strip(page.View(width, height))), " ")
				if strings.Count(view, token) != 1 {
					t.Fatalf("one-time token not shown exactly once: %q", view)
				}
				if contains := strings.Contains(view, "Runtime reload pending") && strings.Contains(view, "previous MCP token may remain accepted"); contains != test.pending {
					t.Fatalf("pending reload warning mismatch: pending=%t view=%q", test.pending, view)
				}
				modalWidth := overlayWidth(width, 88)
				modal := component.Modal(component.WrapModalBody(page.secretOverlayBody(modalWidth), modalWidth), modalWidth)
				var found bool
				for _, target := range page.MouseTargets(3, 5, 7) {
					if target.ID == "overlay.modal" {
						found = true
						want := component.Rect{
							X:     3 + max(0, (width-lipgloss.Width(modal))/2),
							Y:     5 + max(0, (height-lipgloss.Height(modal))/2),
							Width: lipgloss.Width(modal), Height: lipgloss.Height(modal),
						}
						if target.Rect != want {
							t.Fatalf("modal mouse geometry differs from view: got=%+v want=%+v", target.Rect, want)
						}
					}
				}
				if !found {
					t.Fatal("one-time token modal has no mouse target")
				}
			}
			page.Update(tea.KeyPressMsg{Code: tea.KeyEsc})
			if page.overlay != systemOverlayNone || page.secret != "" || page.secretKind != "" || page.secretRuntimeSyncPending {
				t.Fatal("one-time token or reload state survived overlay close")
			}
			if strings.Contains(page.notice, token) || strings.Contains(ansi.Strip(page.View(100, 30)), token) {
				t.Fatal("one-time token leaked into page notice or view")
			}
		})
	}
}

func TestRuntimeConfigLifecycleUsesNativeTUIFlows(t *testing.T) {
	previous := configformat.RootPath()
	t.Cleanup(func() { _ = configformat.SetRootPath(previous) })
	if err := configformat.SetRootPath(filepath.Join(t.TempDir(), "config")); err != nil {
		t.Fatal(err)
	}
	page, err := NewRuntime(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	cmd, err := page.openCommand(ConfigInitialize)
	if err != nil || cmd == nil || page.overlay != systemOverlayOperation || page.external != nil {
		t.Fatalf("initialize flow cmd=%v overlay=%v external=%#v err=%v", cmd != nil, page.overlay, page.external, err)
	}
	page.cancelOperation()
	cmd, err = page.openCommand(ConfigUninitialize)
	if err != nil || cmd != nil || page.overlay != systemOverlayConfirm || page.external != nil {
		t.Fatalf("uninitialize flow cmd=%v overlay=%v external=%#v err=%v", cmd != nil, page.overlay, page.external, err)
	}
	if page.confirm.AffirmativeSelected() {
		t.Fatal("uninitialize confirmation defaulted affirmative")
	}
}

func TestRuntimeExternalCommandUsesExplicitOverlay(t *testing.T) {
	page, _ := NewRuntime(context.Background())
	page.operationID = 4
	external := &application.ExternalCommand{Command: "cm upgrade", Reason: "requires elevation"}
	page.finishOperation(systemOperationMsg{id: 4, command: UpdateApply, external: external})
	if page.overlay != systemOverlayExternal || page.external != external {
		t.Fatalf("external workflow not surfaced: overlay=%v external=%#v", page.overlay, page.external)
	}
	view := page.View(100, 30)
	if !strings.Contains(view, external.Command) || !strings.Contains(view, external.Reason) {
		t.Fatalf("external workflow missing from view: %q", view)
	}
	updated, _ := page.Update(tea.KeyPressMsg{Code: tea.KeyEsc})
	page = updated.(*RuntimePage)
	if page.external != nil || page.overlay != systemOverlayNone {
		t.Fatal("external command survived overlay close")
	}
}

func TestRuntimeForegroundUsesExplicitExternalWorkflow(t *testing.T) {
	page, _ := NewRuntime(t.Context())
	cmd, err := page.openCommand(RuntimeForeground)
	if err != nil || cmd != nil {
		t.Fatalf("foreground workflow err=%v cmd=%v", err, cmd)
	}
	if page.overlay != systemOverlayExternal || page.external == nil {
		t.Fatalf("foreground workflow not external: overlay=%v external=%#v", page.overlay, page.external)
	}
	if page.external.Command != "cm serve" || !strings.Contains(page.external.Reason, "Exit the TUI") {
		t.Fatalf("foreground workflow=%#v", page.external)
	}
}

func TestRuntimeMCPForegroundCommandsUseExplicitExternalWorkflow(t *testing.T) {
	page, _ := NewRuntime(t.Context())
	for _, test := range []struct {
		command SystemCommand
		want    string
	}{
		{command: MCPStdioForeground, want: "cm mcp stdio"},
		{command: MCPHTTPForeground, want: "cm mcp http"},
	} {
		cmd, err := page.openCommand(test.command)
		if err != nil || cmd != nil {
			t.Fatalf("command=%s err=%v cmd=%v", test.command, err, cmd)
		}
		if page.overlay != systemOverlayExternal || page.external == nil || page.external.Command != test.want {
			t.Fatalf("command=%s overlay=%v external=%#v", test.command, page.overlay, page.external)
		}
		page.closeOverlay()
	}
}

func TestRuntimeInstallAndUpdateUseRoutedEditorsAndFailureKeepsDraft(t *testing.T) {
	prepareConfigPageRoot(t)
	page, _ := NewRuntime(t.Context())
	for command, want := range map[SystemCommand]string{InstallRun: "runtime/install", UpdateApply: "runtime/update"} {
		cmd, err := page.openCommand(command)
		if err != nil || cmd == nil {
			t.Fatalf("command=%s cmd=%v err=%v", command, cmd != nil, err)
		}
		navigate, ok := cmd().(NavigateMsg)
		if !ok || strings.Join(navigate.Path, "/") != want {
			t.Fatalf("command=%s navigation=%#v", command, navigate)
		}
	}
	update, err := NewRuntimeRouteAction(t.Context(), "", "update")
	if err != nil {
		t.Fatal(err)
	}
	updated, initEditor := update.Update(update.Init()())
	update = updated.(*RuntimePage)
	if update.editor == nil || update.updateForm == nil || initEditor == nil || update.OverlayActive() {
		t.Fatalf("editor=%v data=%v init=%v overlay=%t err=%v", update.editor != nil, update.updateForm != nil, initEditor != nil, update.OverlayActive(), update.err)
	}
	update.updateForm.TargetVersion = "v-draft"
	update.editor.SetSubmitting(true)
	update.operationID = 7
	follow := update.finishOperation(systemOperationMsg{id: 7, command: UpdateApply, err: fmt.Errorf("update failed")})
	if follow != nil || update.editor == nil || update.updateForm.TargetVersion != "v-draft" || update.editor.Submitting() || !strings.Contains(ansi.Strip(update.View(44, 18)), "update failed") {
		t.Fatalf("follow=%v draft=%#v submitting=%t view=%q", follow != nil, update.updateForm, update.editor.Submitting(), ansi.Strip(update.View(44, 18)))
	}
}

func TestRuntimeCloseCancelsOperation(t *testing.T) {
	page, _ := NewRuntime(t.Context())
	ctx, cancel := context.WithCancel(context.Background())
	page.operationCancel = cancel
	page.Close()
	select {
	case <-ctx.Done():
	default:
		t.Fatal("page close did not cancel operation")
	}
}

func TestRuntimeUpdateOperationsUseInlineTitleNotice(t *testing.T) {
	page, _ := NewRuntime(t.Context())
	for _, test := range []struct {
		name string
		msg  systemOperationMsg
		want string
	}{
		{name: "check", msg: systemOperationMsg{id: 1, command: UpdateCheck, update: updatepkg.CheckResult{Status: updatepkg.StatusUpToDate, Latest: "v1.2.3"}}, want: "latest v1.2.3"},
		{name: "apply", msg: systemOperationMsg{id: 2, command: UpdateApply, notice: "Updated to v1.2.3"}, want: "Updated to v1.2.3"},
	} {
		t.Run(test.name, func(t *testing.T) {
			page.operationID = test.msg.id
			cmd := page.finishOperation(test.msg)
			if !strings.Contains(page.notice, test.want) {
				t.Fatalf("update title notice=%q", page.notice)
			}
			if cmd == nil {
				t.Fatal("update completion did not schedule reload")
			}
			view := page.View(100, 30)
			if !strings.Contains(view, page.notice) {
				t.Fatalf("update notice missing beside page title: %q", view)
			}
		})
	}
}

func TestRuntimeUpdateFailureRemainsErrorFeedback(t *testing.T) {
	page, _ := NewRuntime(t.Context())
	page.operationID = 3
	page.finishOperation(systemOperationMsg{id: 3, command: UpdateApply, err: errors.New("update failed")})
	if page.err == nil || page.err.Error() != "update failed" || page.notice != "" {
		t.Fatalf("failure err=%v notice=%q", page.err, page.notice)
	}
}
