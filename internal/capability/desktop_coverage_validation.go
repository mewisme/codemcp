package capability

import (
	"reflect"
	"strings"
)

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
	if report.DesktopActive {
		counts := DesktopCoverageReadinessOf(report)
		if counts.NativeGap > 0 || counts.UIEntryGap > 0 {
			return errCoverage("cannot activate Desktop with unverified native or UI entrypoints")
		}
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
