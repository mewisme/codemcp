package desktoptransport

import (
	"encoding/json"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/install"
	updatepkg "go.mewis.me/codemcp/internal/update"
)

func TestDesktopInstallRunNeverExposesFirstRunCredentialsOrLayoutPaths(t *testing.T) {
	const token = "mcp_first_run_secret"
	value, ok := projectDesktopMaintenance(capability.InstallRun, application.InstallCurrentResult{
		Install: install.Result{Layout: install.Layout{}, Version: "1.2.3"},
		Setup: application.InstallSetupResult{Initialized: true, ConfigPath: "/home/u/.cm/config.json", MCPToken: token,
			Runtime: &application.RuntimeActionResult{Action: "up", Scope: "system", External: &application.ExternalCommand{Command: "sudo cm up --system", Reason: "elevation required"}}},
		Version: "1.2.3", Binary: "/home/u/.local/bin/cm",
	})
	if !ok {
		t.Fatal("install.run was not projected")
	}
	encoded, _ := json.Marshal(value)
	for _, leak := range []string{token, "/home/u", "config_path", "binary"} {
		if strings.Contains(string(encoded), leak) {
			t.Fatalf("install.run projection leaked %q: %s", leak, encoded)
		}
	}
	got := value.(desktopInstallRun)
	if !got.MCPTokenIssued || got.RuntimeScope != "system" || got.External == nil || got.External.Command != "sudo cm up --system" {
		t.Fatalf("elevation/scope outcome lost: %+v", got)
	}
}

func TestDesktopUpdateApplyReportsExternalHandoffNoopAndNoticesOnly(t *testing.T) {
	external, ok := projectDesktopMaintenance(capability.UpdateApply, application.UpdateApplyResult{
		External: &application.ExternalCommand{Command: "brew upgrade cm", Reason: "installed by a package manager"},
	})
	if !ok || external.(desktopUpdateApply).External == nil || external.(desktopUpdateApply).Changed {
		t.Fatalf("package-owner handoff lost: %#v", external)
	}
	noop, _ := projectDesktopMaintenance(capability.UpdateApply, application.UpdateApplyResult{
		Result: updatepkg.ApplyResult{Current: "1.0.0", Target: "1.0.0"}, Notice: "Already up to date",
	})
	if got := noop.(desktopUpdateApply); got.Changed || got.Notice != "Already up to date" || got.Current != got.Target {
		t.Fatalf("no-op update misreported: %+v", got)
	}
	encoded, _ := json.Marshal(noop)
	if strings.Contains(string(encoded), "Install") || strings.Contains(string(encoded), "Layout") {
		t.Fatalf("update projection exposes install internals: %s", encoded)
	}
	if _, ok := projectDesktopMaintenance(capability.InstallRun, application.UpdateApplyResult{}); ok {
		t.Fatal("projection must be bound to the operation that produced it")
	}
}
