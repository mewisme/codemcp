package capability

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	slashpath "path"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"
)

type DesktopCoverageReadiness struct {
	OperationsLive   int
	OperationsExempt int
	OperationsGap    int
	NativeGap        int
	UIEntryGap       int
	// UIEntryDeferred counts the exact future entry point owned by a plan that
	// has not yet introduced its capability; it never relaxes current gaps.
	UIEntryDeferred int
}

// desktopFutureEntryPoint matches only the canonical deferred Auto Prompt
// session automation entry. Any other name, owner or wording stays a gap.
func desktopFutureEntryPoint(entry DesktopCoverageEntryPoint) bool {
	return entry.Name == "auto-prompt.session-automation" &&
		entry.Owner == "chatgpt-web-shared-sessions" &&
		entry.Status == DesktopCoverageGap &&
		strings.HasPrefix(entry.Requirement, "Deferred future session-specific Auto Prompt")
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
		if entry.Status != DesktopCoverageGap {
			continue
		}
		if desktopFutureEntryPoint(entry) {
			counts.UIEntryDeferred++
		} else {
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
			"desktop cannot activate: %d unproven Go operations, %d native entrypoints, %d UI entrypoints",
			counts.OperationsGap, counts.NativeGap, counts.UIEntryGap,
		)
	}
	if !report.DesktopActive {
		return fmt.Errorf("desktop not activated in canonical product lifecycle")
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
		if err := checkDesktopProductionSources(root, row.SourceEvidence); err != nil {
			return fmt.Errorf("operation %s: %w", row.Operation, err)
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
			!(isDesktopTestSourceName(path) || strings.HasSuffix(path, ".rs")) {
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
			if ok && isRunnableGoTest(fn, name) {
				return true
			}
		}
		return false
	}
	if strings.HasSuffix(path, ".rs") {
		return desktopRustCaseDeclared(name, source)
	}
	return desktopVitestCaseDeclared(name, source)
}

func desktopVitestCaseDeclared(name string, source []byte) bool {
	for i := 0; i < len(source); {
		if source[i] == '/' && i+1 < len(source) {
			if source[i+1] == '/' {
				i += 2
				for i < len(source) && source[i] != '\n' {
					i++
				}
				continue
			}
			if source[i+1] == '*' {
				i += 2
				for i+1 < len(source) && (source[i] != '*' || source[i+1] != '/') {
					i++
				}
				i = min(i+2, len(source))
				continue
			}
		}
		if source[i] == '\'' || source[i] == '"' || source[i] == '`' {
			_, i, _ = desktopScanQuoted(source, i)
			continue
		}
		if !desktopJSIdentifier(source[i]) {
			i++
			continue
		}
		start := i
		for i < len(source) && desktopJSIdentifier(source[i]) {
			i++
		}
		if token := string(source[start:i]); token != "it" && token != "test" {
			continue
		}
		before := start - 1
		for before >= 0 && desktopJSSpace(source[before]) {
			before--
		}
		if before >= 0 && source[before] == '.' {
			continue
		}
		j := i
		for j < len(source) && desktopJSSpace(source[j]) {
			j++
		}
		if j >= len(source) || source[j] != '(' {
			continue
		}
		j++
		for j < len(source) && desktopJSSpace(source[j]) {
			j++
		}
		if j >= len(source) || (source[j] != '\'' && source[j] != '"' && source[j] != '`') {
			continue
		}
		value, end, ok := desktopScanQuoted(source, j)
		for end < len(source) && desktopJSSpace(source[end]) {
			end++
		}
		if ok && value == name && end < len(source) && source[end] == ',' && desktopVitestCallbackPresent(source[end+1:]) {
			return true
		}
	}
	return false
}

func desktopVitestCallbackPresent(source []byte) bool {
	i := 0
	for i < len(source) && desktopJSSpace(source[i]) {
		i++
	}
	if i >= len(source) {
		return false
	}
	if source[i] == '(' {
		return true
	}
	for _, prefix := range []string{"async", "function"} {
		if strings.HasPrefix(string(source[i:]), prefix) {
			end := i + len(prefix)
			if end < len(source) && (desktopJSSpace(source[end]) || source[end] == '(' || source[end] == '*') {
				return true
			}
		}
	}
	return false
}

func desktopScanQuoted(source []byte, start int) (string, int, bool) {
	quote := source[start]
	valid := true
	var value strings.Builder
	for i := start + 1; i < len(source); i++ {
		if source[i] == '\\' {
			if i+1 >= len(source) {
				return "", len(source), false
			}
			i++
			value.WriteByte(source[i])
			continue
		}
		if source[i] == quote {
			return value.String(), i + 1, valid
		}
		if source[i] == '\n' && quote != '`' || quote == '`' && source[i] == '$' && i+1 < len(source) && source[i+1] == '{' {
			valid = false
		}
		value.WriteByte(source[i])
	}
	return "", len(source), false
}

func desktopJSIdentifier(ch byte) bool {
	return ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' ||
		ch >= '0' && ch <= '9' || ch == '_' || ch == '$'
}

func desktopJSSpace(ch byte) bool {
	return ch == ' ' || ch == '\n' || ch == '\r' || ch == '\t'
}

func isRunnableGoTest(fn *ast.FuncDecl, name string) bool {
	if fn.Recv != nil || fn.Body == nil || fn.Name.Name != name ||
		!strings.HasPrefix(name, "Test") || name == "TestMain" ||
		fn.Type.Results != nil || fn.Type.TypeParams != nil ||
		fn.Type.Params == nil || len(fn.Type.Params.List) != 1 {
		return false
	}
	suffix := strings.TrimPrefix(name, "Test")
	if suffix == "" {
		return false
	}
	first, _ := utf8.DecodeRuneInString(suffix)
	if unicode.IsLower(first) {
		return false
	}
	parameter := fn.Type.Params.List[0]
	if len(parameter.Names) != 1 {
		return false
	}
	pointer, ok := parameter.Type.(*ast.StarExpr)
	if !ok {
		return false
	}
	selector, ok := pointer.X.(*ast.SelectorExpr)
	if !ok || selector.Sel.Name != "T" {
		return false
	}
	packageName, ok := selector.X.(*ast.Ident)
	return ok && packageName.Name == "testing"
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
	if name == "" || name == "." || filepath.IsAbs(name) || slashpath.IsAbs(name) ||
		slashpath.Clean(name) != name || name == ".." || strings.HasPrefix(name, "../") ||
		strings.ContainsAny(name, "\\:") {
		return fmt.Errorf("invalid source evidence path %q", name)
	}
	path := filepath.Join(root, filepath.FromSlash(name))
	if _, err := os.Stat(path); err != nil {
		return fmt.Errorf("evidence file %s: %w", name, err)
	}
	resolvedRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return err
	}
	resolvedPath, err := filepath.EvalSymlinks(path)
	if err != nil {
		return fmt.Errorf("evidence file %s: %w", name, err)
	}
	relative, err := filepath.Rel(resolvedRoot, resolvedPath)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return fmt.Errorf("evidence file escapes repository: %s", name)
	}
	return nil
}
