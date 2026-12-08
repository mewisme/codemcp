package capability

import (
	"strings"
	"testing"
)

func TestDesktopEntryPointReadinessIsProvenPerEntrypointWithOnlyAutoPromptDeferred(t *testing.T) {
	report, err := DesktopCoverageSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	root := capabilityRepositoryRoot(t)
	deferred := 0
	for _, entry := range append(append([]DesktopCoverageEntryPoint(nil), report.Native...), report.UIEntryPoints...) {
		if desktopFutureEntryPoint(entry) {
			deferred++
			if len(entry.TestEvidence) != 0 {
				t.Errorf("deferred entrypoint must not carry proof: %+v", entry)
			}
			continue
		}
		if entry.Status != DesktopCoverageLive || len(entry.TestEvidence) == 0 {
			t.Errorf("current entrypoint lacks independent runnable evidence: %+v", entry)
		}
	}
	if deferred != 1 {
		t.Fatalf("exactly the Auto Prompt session automation entry may be deferred, got %d", deferred)
	}
	if err := CheckDesktopCoverageEvidence(root, report); err != nil {
		t.Fatal(err)
	}
	for _, entry := range report.Native {
		if strings.Contains(entry.Source, ";") {
			t.Errorf("native source must be one concrete file: %+v", entry)
		}
	}
	developerOnly := map[string]bool{"native.runtime.dev-restart": true, "advanced.generic-json": true}
	for _, entry := range append(append([]DesktopCoverageEntryPoint(nil), report.Native...), report.UIEntryPoints...) {
		if developerOnly[entry.Name] && entry.Mode != DesktopModeDeveloper {
			t.Errorf("developer entrypoint lost its mode gate: %+v", entry)
		}
	}
	for _, row := range report.Operations {
		if row.State == DesktopCoverageLive && row.Mode == DesktopModeDeveloper {
			t.Fatalf("developer operation inadvertently certified: %s", row.Operation)
		}
	}
	counts := DesktopCoverageReadinessOf(report)
	if counts.NativeGap != 0 || counts.UIEntryGap != 0 || counts.UIEntryDeferred != 1 || counts.OperationsGap != 0 {
		t.Fatalf("unexpected readiness counts: %+v", counts)
	}
	if err := CheckDesktopActivationReady(report); err != nil {
		t.Fatalf("complete Desktop parity rejected: %v", err)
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
