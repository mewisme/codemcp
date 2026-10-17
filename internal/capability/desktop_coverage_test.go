package capability

import (
	"bytes"
	"os"
	"path/filepath"
	"reflect"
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

	t.Run("no implicit full Desktop activation", func(t *testing.T) {
		mutated := baseline
		mutated.DesktopActive = true
		if err := ValidateDesktopCoverage(mutated); err == nil {
			t.Fatal("activated incomplete Desktop surface")
		}
	})
	t.Run("false live proof", func(t *testing.T) {
		mutated := baseline
		mutated.Operations = append([]DesktopCoverageRow(nil), baseline.Operations...)
		for i := range mutated.Operations {
			if mutated.Operations[i].State == DesktopCoverageGap {
				mutated.Operations[i].State = DesktopCoverageLive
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
		"prompt.manager": false,
		"llm.management": false,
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
		"effects":                        func(row *DesktopCoverageRow) { row.Effects.Destructive = !row.Effects.Destructive },
		"typed adapter without evidence": func(row *DesktopCoverageRow) { row.State = DesktopCoverageLive },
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

func ValidateDesktopCoverage(report DesktopCoverageReport) error {
	expected, err := DesktopCoverageSnapshot()
	if err != nil {
		return err
	}
	if report.Version != DesktopCoverageVersion || report.InventoryVersion != InventoryVersion {
		return errCoverage("invalid coverage version")
	}
	if report.DesktopActive && containsDesktopGap(report.Operations) {
		return errCoverage("cannot activate Desktop while gaps remain")
	}
	if report.DesktopActive != SurfaceActive(SurfaceDesktop) {
		return errCoverage("Desktop active state diverges from canonical lifecycle")
	}
	if len(report.Operations) != len(expected.Operations) {
		return errCoverage("Desktop operations do not match canonical Go inventory")
	}
	seen := map[ID]bool{}
	reference := map[ID]DesktopCoverageRow{}
	for _, row := range expected.Operations {
		reference[row.Operation] = row
	}
	for _, row := range report.Operations {
		canonical, ok := reference[row.Operation]
		if !ok || seen[row.Operation] {
			return errCoverage("unknown or duplicate canonical operation")
		}
		seen[row.Operation] = true
		if row.ResourceKind != canonical.ResourceKind || row.CanonicalOwner != canonical.CanonicalOwner ||
			row.Kind != canonical.Kind || row.Audience != canonical.Audience ||
			row.Authorization != canonical.Authorization || row.Risk != canonical.Risk ||
			!reflect.DeepEqual(row.Confirmation, canonical.Confirmation) ||
			!reflect.DeepEqual(row.Effects, canonical.Effects) ||
			!reflect.DeepEqual(row.CLIBinding, canonical.CLIBinding) ||
			!reflect.DeepEqual(row.MCPTools, canonical.MCPTools) ||
			!reflect.DeepEqual(row.DesktopContract, canonical.DesktopContract) {
			return errCoverage("canonical operation, ownership or authorization contract drifted")
		}
		if row.Route == "/settings" || strings.HasPrefix(row.Route, "/settings/") {
			return errCoverage("Go runtime operation routed into Desktop-local Settings")
		}
		if row.Mode != canonical.Mode || row.State != canonical.State {
			return errCoverage("coverage mode/state diverges from reviewed canonical contract")
		}
		if row.State == DesktopCoverageLive {
			if row.Route == "" || len(row.TestEvidence) == 0 || strings.Contains(row.TypedInput, "unverified") ||
				strings.Contains(row.TypedOutput, "unverified") || strings.Contains(row.Progress, "unverified") ||
				strings.Contains(row.ResourceScope, "unverified") || strings.Contains(row.Availability, "unverified") ||
				strings.Contains(row.Preconditions, "unverified") {
				return errCoverage("live Desktop row lacks typed adapter, binding, preconditions, progress or tests")
			}
		}
		if row.State == DesktopCoverageExempt && row.Route != "" {
			return errCoverage("exempt internal operation exposes human Desktop route")
		}
		if strings.TrimSpace(row.Reason) == "" || strings.TrimSpace(row.SourceEvidence) == "" {
			return errCoverage("unjustified coverage classification")
		}
	}
	if !reflect.DeepEqual(report.Native, expected.Native) || !reflect.DeepEqual(report.UIEntryPoints, expected.UIEntryPoints) {
		return errCoverage("native/UI entrypoint modes, source owner, gap, or policy changed without review")
	}
	return nil
}

func containsDesktopGap(rows []DesktopCoverageRow) bool {
	for _, row := range rows {
		if row.State == DesktopCoverageGap {
			return true
		}
	}
	return false
}

func errCoverage(message string) error { return &desktopCoverageError{message} }

type desktopCoverageError struct{ message string }

func (err *desktopCoverageError) Error() string { return err.message }
