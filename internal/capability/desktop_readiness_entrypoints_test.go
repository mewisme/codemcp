package capability

import (
	"strings"
	"testing"
)

func TestDesktopEntryPointReadinessRetainsSeparateNativeAndGoBoundaries(t *testing.T) {
	report, err := DesktopCoverageSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	native := make(map[string]DesktopCoverageEntryPoint, len(report.Native))
	for _, entry := range report.Native {
		native[entry.Name] = entry
	}
	ui := make(map[string]DesktopCoverageEntryPoint, len(report.UIEntryPoints))
	for _, entry := range report.UIEntryPoints {
		ui[entry.Name] = entry
	}
	for _, name := range []string{"native.runtime.discovery", "native.runtime.bootstrap", "native.runtime.lifecycle", "native.webview.lifecycle", "native.tunnel.reconnect"} {
		entry, ok := native[name]
		if !ok || entry.Mode != DesktopModeNormal || entry.Status != DesktopCoverageGap || len(entry.TestEvidence) != 0 {
			t.Errorf("native readiness must not inherit a Go operation's live proof: %s: %+v", name, entry)
		}
	}
	for _, name := range []string{"runtime.management", "direct.invocation", "native.deep-links"} {
		entry, ok := ui[name]
		if !ok || entry.Mode != DesktopModeNormal || entry.Status != DesktopCoverageGap || len(entry.TestEvidence) != 0 {
			t.Errorf("UI entry must remain unverified independently of Go coverage: %s: %+v", name, entry)
		}
	}
	for _, name := range []string{"desktop.settings", "command.center", "runtime.routes", "sidebar.menus", "llm.management", "titlebar.system-center"} {
		entry, ok := ui[name]
		if !ok || entry.Mode != DesktopModeNormal || entry.Status != DesktopCoverageLive || len(entry.TestEvidence) < 3 {
			t.Errorf("reviewed Desktop shell entrypoint lacks independent runnable UI evidence: %s: %+v", name, entry)
		}
	}
	dev, ok := native["native.runtime.dev-restart"]
	if !ok || dev.Mode != DesktopModeDeveloper || dev.Status != DesktopCoverageGap || len(dev.TestEvidence) != 0 ||
		!strings.Contains(dev.Requirement, "mode-gated") {
		t.Fatalf("source rebuild/restart cannot be certified as a normal action: %+v", dev)
	}
	json, ok := ui["advanced.generic-json"]
	if !ok || json.Mode != DesktopModeDeveloper || json.Status != DesktopCoverageGap {
		t.Fatalf("Advanced JSON must remain developer-only and unverified: %+v", json)
	}
	for _, row := range report.Operations {
		if row.State == DesktopCoverageLive && row.Mode == DesktopModeDeveloper {
			t.Fatalf("developer operation inadvertently certified: %s", row.Operation)
		}
	}
	counts := DesktopCoverageReadinessOf(report)
	if counts.NativeGap != len(report.Native) || counts.UIEntryGap != len(report.UIEntryPoints)-7 {
		t.Fatalf("native and UI entrypoints must have independent truthful gap counts: %+v", counts)
	}
	if err := CheckDesktopActivationReady(report); err == nil || !strings.Contains(err.Error(), "unproven") {
		t.Fatalf("incomplete native/Go/UI readiness accepted: %v", err)
	}
}

func TestDesktopEntryPointReviewRejectsSourceOwnerModeOrStatusForgery(t *testing.T) {
	base, err := DesktopCoverageSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		native bool
		target string
		mutate func(*DesktopCoverageEntryPoint)
	}{
		{"developer mode bypass", true, "native.runtime.dev-restart", func(e *DesktopCoverageEntryPoint) { e.Mode = DesktopModeNormal }},
		{"native false live", true, "native.runtime.discovery", func(e *DesktopCoverageEntryPoint) {
			e.Status = DesktopCoverageLive
			e.TestEvidence = []string{"internal/capability/desktop_coverage_test.go#TestDesktopCoverageKnownBoundaries"}
		}},
		{"native Go-owner substitution", true, "native.runtime.lifecycle", func(e *DesktopCoverageEntryPoint) { e.Owner = "go-runtime" }},
		{"native source substitution", true, "native.runtime.bootstrap", func(e *DesktopCoverageEntryPoint) { e.Source = "internal/runtime/desktoptransport/operations.go" }},
		{"UI developer mode bypass", false, "advanced.generic-json", func(e *DesktopCoverageEntryPoint) { e.Mode = DesktopModeNormal }},
		{"UI false live", false, "runtime.management", func(e *DesktopCoverageEntryPoint) {
			e.Status = DesktopCoverageLive
			e.TestEvidence = []string{"internal/capability/desktop_coverage_test.go#TestDesktopCoverageKnownBoundaries"}
		}},
		{"UI owner substitution", false, "native.deep-links", func(e *DesktopCoverageEntryPoint) { e.Owner = "go-runtime" }},
		{"UI source substitution", false, "runtime.routes", func(e *DesktopCoverageEntryPoint) { e.Source = "desktop/src/operator/runtime.tsx" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			report := base
			if tc.native {
				report.Native = append([]DesktopCoverageEntryPoint(nil), base.Native...)
			} else {
				report.UIEntryPoints = append([]DesktopCoverageEntryPoint(nil), base.UIEntryPoints...)
			}
			entries := report.UIEntryPoints
			if tc.native {
				entries = report.Native
			}
			found := false
			for i := range entries {
				if entries[i].Name == tc.target {
					tc.mutate(&entries[i])
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("missing canonical entrypoint %s", tc.target)
			}
			if err := ValidateDesktopCoverage(report); err == nil {
				t.Fatal("accepted unreviewed native/UI readiness, mode, source or owner change")
			}
			if err := CheckDesktopCoverageEvidence(capabilityRepositoryRoot(t), report); err == nil {
				t.Fatal("evidence checker accepted forged entrypoint")
			}
		})
	}
}
