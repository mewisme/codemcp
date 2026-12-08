package capability

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDesktopCoverageGeneratedContractAndDrift(t *testing.T) {
	report, err := DesktopCoverageSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateDesktopCoverage(report); err != nil {
		t.Fatal(err)
	}
	generated, err := DesktopCoverageJSON()
	if err != nil {
		t.Fatal(err)
	}
	onDisk, err := os.ReadFile(filepath.Join(capabilityRepositoryRoot(t), "internal/capability/desktop_coverage.generated.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(generated, onDisk) {
		t.Fatal("Desktop capability coverage contract drifted (operations, permissions, risks, ownership or evidence); review and regenerate with go run ./cmd/desktopcoverage -write")
	}
}

func TestDesktopCoverageRejectsFalseLiveAndEntryPointLeaks(t *testing.T) {
	baseline, err := DesktopCoverageSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if len(baseline.Operations) == 0 {
		t.Fatal("missing canonical operations")
	}

	t.Run("Desktop cannot drop its active lifecycle state", func(t *testing.T) {
		mutated := baseline
		mutated.DesktopActive = false
		if err := ValidateDesktopCoverage(mutated); err == nil {
			t.Fatal("accepted Desktop active state diverging from canonical lifecycle")
		}
	})
	t.Run("false live proof", func(t *testing.T) {
		mutated := baseline
		mutated.Operations = append([]DesktopCoverageRow(nil), baseline.Operations...)
		for i := range mutated.Operations {
			if mutated.Operations[i].State == DesktopCoverageLive {
				mutated.Operations[i].TestEvidence = nil
				break
			}
		}
		if err := ValidateDesktopCoverage(mutated); err == nil {
			t.Fatal("accepted live operation without typed route/scope/progress/test proof")
		}
	})
	t.Run("runtime config in desktop settings", func(t *testing.T) {
		mutated := baseline
		mutated.Operations = append([]DesktopCoverageRow(nil), baseline.Operations...)
		for i := range mutated.Operations {
			if mutated.Operations[i].Operation == ConfigGet {
				mutated.Operations[i].Route = "/settings"
				break
			}
		}
		if err := ValidateDesktopCoverage(mutated); err == nil {
			t.Fatal("accepted Go runtime config in Desktop-only Settings")
		}
	})
	t.Run("developer entry unguarded", func(t *testing.T) {
		mutated := baseline
		mutated.UIEntryPoints = append([]DesktopCoverageEntryPoint(nil), baseline.UIEntryPoints...)
		for i := range mutated.UIEntryPoints {
			if mutated.UIEntryPoints[i].Name == "advanced.generic-json" {
				mutated.UIEntryPoints[i].Mode = DesktopModeNormal
				break
			}
		}
		if err := ValidateDesktopCoverage(mutated); err == nil {
			t.Fatal("accepted Advanced JSON as normal mode")
		}
	})
	t.Run("agent internal promoted to operator", func(t *testing.T) {
		mutated := baseline
		mutated.Operations = append([]DesktopCoverageRow(nil), baseline.Operations...)
		for i := range mutated.Operations {
			if mutated.Operations[i].Mode == DesktopModeInternal {
				mutated.Operations[i].Mode = DesktopModeNormal
				mutated.Operations[i].Route = "/runtime"
				break
			}
		}
		if err := ValidateDesktopCoverage(mutated); err == nil {
			t.Fatal("promoted agent/protocol operation into human UI")
		}
	})
	t.Run("duplicate operation", func(t *testing.T) {
		mutated := baseline
		mutated.Operations = append(append([]DesktopCoverageRow(nil), baseline.Operations...), baseline.Operations[0])
		if err := ValidateDesktopCoverage(mutated); err == nil {
			t.Fatal("accepted duplicate coverage row")
		}
	})
}

func TestDesktopCoverageKnownBoundaries(t *testing.T) {
	report, err := DesktopCoverageSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	root := capabilityRepositoryRoot(t)
	mandatory := map[string]bool{
		"desktop.settings": false, "runtime.management": false, "command.center": false,
		"titlebar.system-center": false, "runtime.routes": false, "sidebar.menus": false,
		"native.deep-links": false, "advanced.generic-json": false, "direct.invocation": false,
		"prompt.manager":                 false,
		"auto-prompt.session-automation": false,
		"llm.management":                 false,
	}
	for _, entry := range report.UIEntryPoints {
		if _, ok := mandatory[entry.Name]; !ok {
			t.Fatalf("unreviewed UI entry point %q", entry.Name)
		}
		mandatory[entry.Name] = true
		if _, err := os.Stat(filepath.Join(root, entry.Source)); err != nil {
			t.Fatalf("UI entry point %s source %s: %v", entry.Name, entry.Source, err)
		}
		if entry.Status == DesktopCoverageLive && strings.TrimSpace(entry.Requirement) == "" {
			t.Fatalf("UI entry point %s has no regression evidence", entry.Name)
		}
	}
	for entry, found := range mandatory {
		if !found {
			t.Errorf("missing UI entry point coverage %s", entry)
		}
	}
	for _, entry := range report.Native {
		if _, err := os.Stat(filepath.Join(root, entry.Source)); err != nil {
			t.Fatalf("native entry %s source %s: %v", entry.Name, entry.Source, err)
		}
	}
}

func TestDesktopCoverageDetectsCanonicalMetadataAndRegistryDrift(t *testing.T) {
	baseline, err := DesktopCoverageSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	index := -1
	for i, row := range baseline.Operations {
		if row.Operation == ConfigSet {
			index = i
			break
		}
	}
	if index < 0 {
		t.Fatal("missing canonical config mutation")
	}
	mutations := map[string]func(*DesktopCoverageRow){
		"owner":      func(row *DesktopCoverageRow) { row.CanonicalOwner = "desktop" },
		"permission": func(row *DesktopCoverageRow) { row.Authorization = AuthorizationAgent },
		"risk":       func(row *DesktopCoverageRow) { row.Risk = RiskNone },
		"confirmation": func(row *DesktopCoverageRow) {
			if row.Confirmation.Mode == ConfirmationRequired {
				row.Confirmation.Mode = ConfirmationNone
			} else {
				row.Confirmation.Mode = ConfirmationRequired
			}
		},
		"effects":                               func(row *DesktopCoverageRow) { row.Effects.Destructive = !row.Effects.Destructive },
		"certified operation downgraded to gap": func(row *DesktopCoverageRow) { row.State = DesktopCoverageGap },
		"live proof evidence removed":           func(row *DesktopCoverageRow) { row.TestEvidence = nil },
	}
	for name, mutate := range mutations {
		t.Run(name, func(t *testing.T) {
			changed := baseline
			changed.Operations = append([]DesktopCoverageRow(nil), baseline.Operations...)
			mutate(&changed.Operations[index])
			if err := ValidateDesktopCoverage(changed); err == nil {
				t.Fatalf("accepted drift in %s", name)
			}
		})
	}
	t.Run("removed operation", func(t *testing.T) {
		changed := baseline
		changed.Operations = append([]DesktopCoverageRow(nil), baseline.Operations[1:]...)
		if err := ValidateDesktopCoverage(changed); err == nil {
			t.Fatal("accepted omitted capability")
		}
	})
	t.Run("unknown operation", func(t *testing.T) {
		changed := baseline
		changed.Operations = append([]DesktopCoverageRow(nil), baseline.Operations...)
		changed.Operations[index].Operation = ID("new.unclassified")
		if err := ValidateDesktopCoverage(changed); err == nil {
			t.Fatal("accepted unknown capability")
		}
	})
}
