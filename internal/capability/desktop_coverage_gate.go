package capability

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var desktopVitestCase = regexp.MustCompile("(?m)^\\s*(?:it|test)\\s*\\(\\s*[\"'`]([^\"'`\\r\\n]+)[\"'`]")

type DesktopCoverageReadiness struct {
	OperationsLive   int
	OperationsExempt int
	OperationsGap    int
	NativeGap        int
	UIEntryGap       int
}

func DesktopCoverageReadinessOf(report DesktopCoverageReport) DesktopCoverageReadiness {
	var counts DesktopCoverageReadiness
	for _, row := range report.Operations {
		switch row.State {
		case DesktopCoverageLive:
			counts.OperationsLive++
		case DesktopCoverageExempt:
			counts.OperationsExempt++
		case DesktopCoverageGap:
			counts.OperationsGap++
		}
	}
	for _, entry := range report.Native {
		if entry.Status == DesktopCoverageGap {
			counts.NativeGap++
		}
	}
	for _, entry := range report.UIEntryPoints {
		if entry.Status == DesktopCoverageGap {
			counts.UIEntryGap++
		}
	}
	return counts
}

func CheckDesktopActivationReady(report DesktopCoverageReport) error {
	if err := ValidateDesktopCoverage(report); err != nil {
		return err
	}
	counts := DesktopCoverageReadinessOf(report)
	if counts.OperationsGap > 0 || counts.NativeGap > 0 || counts.UIEntryGap > 0 {
		return fmt.Errorf(
			"Desktop cannot activate: %d unproven Go operations, %d native entrypoints, %d UI entrypoints",
			counts.OperationsGap, counts.NativeGap, counts.UIEntryGap,
		)
	}
	if !report.DesktopActive {
		return fmt.Errorf("Desktop not activated in canonical product lifecycle")
	}
	return nil
}

func CheckDesktopCoverageEvidence(root string, report DesktopCoverageReport) error {
	if err := ValidateDesktopCoverage(report); err != nil {
		return err
	}
	for _, row := range report.Operations {
		if row.State != DesktopCoverageLive {
			continue
		}
		if err := checkDesktopTestEvidence(root, row.TestEvidence); err != nil {
			return fmt.Errorf("operation %s: %w", row.Operation, err)
		}
	}
	for _, entry := range append(append([]DesktopCoverageEntryPoint(nil), report.Native...), report.UIEntryPoints...) {
		if entry.Status == DesktopCoverageLive {
			if err := checkDesktopEvidenceFile(root, entry.Source); err != nil {
				return fmt.Errorf("entrypoint %s: %w", entry.Name, err)
			}
			if err := checkDesktopTestEvidence(root, entry.TestEvidence); err != nil {
				return fmt.Errorf("entrypoint %s: %w", entry.Name, err)
			}
		} else if err := checkDesktopEvidencePath(root, entry.Source); err != nil {
			return fmt.Errorf("entrypoint %s: %w", entry.Name, err)
		}
	}
	return nil
}

func checkDesktopTestEvidence(root string, evidence []string) error {
	if len(evidence) == 0 {
		return fmt.Errorf("live capability has no regression-test evidence")
	}
	for _, item := range evidence {
		path, testName, ok := strings.Cut(item, "#")
		if !ok || strings.TrimSpace(testName) == "" ||
			!(strings.HasSuffix(path, ".test.ts") || strings.HasSuffix(path, ".test.tsx") ||
				strings.HasSuffix(path, "_test.go")) {
			return fmt.Errorf("test evidence must name a test file and a specific test: %q", item)
		}
		if err := checkDesktopEvidenceFile(root, path); err != nil {
			return err
		}
		data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(path)))
		if err != nil {
			return err
		}
		if !desktopTestCaseDeclared(path, testName, data) {
			return fmt.Errorf("declared test %q missing from %s", testName, path)
		}
	}
	return nil
}

func desktopTestCaseDeclared(path, name string, source []byte) bool {
	if strings.HasSuffix(path, "_test.go") {
		file, err := parser.ParseFile(token.NewFileSet(), path, source, 0)
		if err != nil {
			return false
		}
		for _, declaration := range file.Decls {
			fn, ok := declaration.(*ast.FuncDecl)
			if ok && fn.Recv == nil && strings.HasPrefix(fn.Name.Name, "Test") &&
				fn.Name.Name == name {
				return true
			}
		}
		return false
	}
	for _, match := range desktopVitestCase.FindAllSubmatch(source, -1) {
		if string(match[1]) == name {
			return true
		}
	}
	return false
}

func checkDesktopEvidenceFile(root, name string) error {
	if err := checkDesktopEvidencePath(root, name); err != nil {
		return err
	}
	info, err := os.Stat(filepath.Join(root, filepath.FromSlash(name)))
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("evidence is not a regular source file: %s", name)
	}
	return nil
}

func checkDesktopEvidencePath(root, name string) error {
	if name == "" || filepath.IsAbs(name) || filepath.Clean(name) != name ||
		strings.HasPrefix(name, "..") || strings.Contains(name, "\\") {
		return fmt.Errorf("invalid source evidence path %q", name)
	}
	path := filepath.Join(root, filepath.FromSlash(name))
	if _, err := os.Stat(path); err != nil {
		return fmt.Errorf("evidence file %s: %w", name, err)
	}
	return nil
}
