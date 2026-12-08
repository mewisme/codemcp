package capability

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDesktopParityProofGateAndPromptDeferredBoundary(t *testing.T) {
	report, err := DesktopCoverageSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	root := capabilityRepositoryRoot(t)
	if err := CheckDesktopCoverageEvidence(root, report); err != nil {
		t.Fatal(err)
	}
	counts := DesktopCoverageReadinessOf(report)
	if counts.OperationsGap != 0 || counts.NativeGap != 0 || counts.UIEntryGap != 0 || counts.UIEntryDeferred != 1 {
		t.Fatalf("Desktop gap ledger must be empty apart from the deferred Auto Prompt entry: %+v", counts)
	}
	if err := CheckDesktopActivationReady(report); err != nil {
		t.Fatalf("certified Desktop parity rejected: %v", err)
	}
	var prompt, autoPrompt *DesktopCoverageEntryPoint
	for i := range report.UIEntryPoints {
		switch report.UIEntryPoints[i].Name {
		case "prompt.manager":
			prompt = &report.UIEntryPoints[i]
		case "auto-prompt.session-automation":
			autoPrompt = &report.UIEntryPoints[i]
		}
	}
	if prompt == nil || prompt.Status != DesktopCoverageLive || len(prompt.TestEvidence) < 3 {
		t.Fatal("Prompt manager must have real global/workspace CRUD, Go preview and binding evidence")
	}
	if autoPrompt == nil || autoPrompt.Status != DesktopCoverageGap ||
		autoPrompt.Owner != "chatgpt-web-shared-sessions" ||
		!strings.Contains(autoPrompt.Requirement, "Deferred") {
		t.Fatal("future session-specific Auto Prompt must remain an explicit owned gap")
	}
}

func TestDesktopParityProofRejectsMissingAndForgedEvidence(t *testing.T) {
	report, err := DesktopCoverageSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	root := capabilityRepositoryRoot(t)
	for i := range report.UIEntryPoints {
		if report.UIEntryPoints[i].Name != "prompt.manager" {
			continue
		}
		legitimate := report.UIEntryPoints[i].TestEvidence
		for label, evidence := range map[string][]string{
			"missing":        nil,
			"unknown-test":   {"desktop/src/operator/prompt-manager/manager.test.tsx#Imaginary bypass test"},
			"untracked-file": {"desktop/src/operator/prompt-manager/not-a-test.tsx#CRUD"},
			"traversal":      {"../../../../etc/passwd#root"},
			"generic":        {"desktop/src/operator/prompt-manager/manager.test.tsx"},
			"describe-only":  {"desktop/src/operator/prompt-manager/manager.test.tsx#Prompt Manager Go scope and Preview"},
			"partial-label":  {"desktop/src/operator/prompt-manager/manager.test.tsx#passes supplied required arguments to Go renderer"},
		} {
			t.Run(label, func(t *testing.T) {
				report.UIEntryPoints[i].TestEvidence = evidence
				if err := checkDesktopTestEvidence(root, evidence); err == nil {
					t.Fatal("accepted nonexistent, missing or unscoped live test proof")
				}
			})
		}
		report.UIEntryPoints[i].TestEvidence = legitimate
		break
	}
	if err := CheckDesktopCoverageEvidence(root, report); err != nil {
		t.Fatalf("baseline legitimate proof denied: %v", err)
	}
}

func TestDesktopParityProofMatchesExecutableTestDeclarations(t *testing.T) {
	source := []byte(`package capability
// func TestFake(t *testing.T) {}
func TestReal(t *testing.T) {}
func TestNoParameter() {}
func TestWrongParameter(value string) {}
func TestWrongReturn(t *testing.T) error { return nil }
func Testbad(t *testing.T) {}
func TestMain(m *testing.M) {}
func TestGeneric[T any](t *testing.T) {}
`)
	for name, accepted := range map[string]bool{
		"TestReal":           true,
		"TestFake":           false,
		"TestNoParameter":    false,
		"TestWrongParameter": false,
		"TestWrongReturn":    false,
		"Testbad":            false,
		"TestMain":           false,
		"TestGeneric":        false,
	} {
		if got := desktopTestCaseDeclared("coverage_test.go", name, source); got != accepted {
			t.Fatalf("Go test proof %s accepted=%t, want %t", name, got, accepted)
		}
	}
	vitest := []byte(`describe("Human suite", () => {
  // it("Forged from comment", () => {})
  it("Full active check", async () => {})
  it.skip("Skipped cannot certify", () => {})
  const fake = "it(\\"Forged from literal\\", () => {})"
})`)
	for label, accepted := range map[string]bool{
		"Human suite":            false,
		"Full active check":      true,
		"active check":           false,
		"Forged from comment":    false,
		"Forged from literal":    false,
		"Skipped cannot certify": false,
	} {
		if got := desktopTestCaseDeclared("view.test.tsx", label, vitest); got != accepted {
			t.Fatalf("executable test proof %q accepted=%t, want %t", label, got, accepted)
		}
	}
}

func TestDesktopParityProofRejectsCommentedTemplateAndDisabledVitestCases(t *testing.T) {
	source := []byte("describe('proof', () => {\n" +
		"  /*\n    it('block-commented', () => {})\n  */\n" +
		"  const example = `\n    it('template-decoy', () => {})\n  `\n" +
		"  const escaped = \"it('quoted-decoy', () => {})\"\n" +
		"  // test('line-commented', () => {})\n" +
		"  it.skip('skipped', () => {})\n" +
		"  it.todo('todo')\n" +
		"  it.each([])('parameterized', () => {})\n" +
		"  it('missing-callback')\n" +
		"  it('undefined-callback', undefined)\n" +
		"  it('null-callback', null)\n" +
		"  it('literal-callback', 'hello')\n" +
		"  it('boolean-callback', false)\n" +
		"  it('numeric-callback', 42)\n" +
		"  it('object-callback', {})\n" +
		"  object.it('property', () => {})\n" +
		"  it ( 'active-with-spacing', async () => {})\n" +
		"  test('active-function', function () {})\n" +
		"  test('active-single', () => {})\n" +
		"})")
	for name, want := range map[string]bool{
		"block-commented": false, "template-decoy": false,
		"quoted-decoy": false, "line-commented": false,
		"skipped": false, "todo": false, "parameterized": false,
		"missing-callback": false, "undefined-callback": false,
		"null-callback": false, "literal-callback": false,
		"boolean-callback": false, "numeric-callback": false,
		"object-callback": false, "property": false,
		"active-with-spacing": true, "active-function": true, "active-single": true,
	} {
		if got := desktopTestCaseDeclared("evidence.test.tsx", name, source); got != want {
			t.Fatalf("Vitest %q declared=%t, expected=%t", name, got, want)
		}
	}
}

func TestDesktopParityProofRejectsExternalSymlinkEvidence(t *testing.T) {
	root := t.TempDir()
	external := filepath.Join(t.TempDir(), "outside.test.ts")
	if err := os.WriteFile(external, []byte(`it("pretend coverage", () => {})`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "desktop"), 0o700); err != nil {
		t.Fatal(err)
	}
	name := "desktop/forged.test.ts"
	if err := os.Symlink(external, filepath.Join(root, filepath.FromSlash(name))); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if err := checkDesktopTestEvidence(root, []string{name + "#pretend coverage"}); err == nil || !strings.Contains(err.Error(), "escapes repository") {
		t.Fatalf("accepted external proof evidence: %v", err)
	}
	internal := filepath.Join(root, "desktop", "real.test.ts")
	if err := os.WriteFile(internal, []byte(`it("verified coverage", () => {})`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := checkDesktopTestEvidence(root, []string{"desktop/real.test.ts#verified coverage"}); err != nil {
		t.Fatalf("rejected valid in-repository evidence: %v", err)
	}
}

func TestDesktopActivationRejectsAnyReintroducedCurrentGap(t *testing.T) {
	report, err := DesktopCoverageSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if err := CheckDesktopActivationReady(report); err != nil {
		t.Fatalf("certified Desktop parity rejected: %v", err)
	}
	for i := range report.Operations {
		if report.Operations[i].State != DesktopCoverageLive {
			continue
		}
		mutated := report
		mutated.Operations = append([]DesktopCoverageRow(nil), report.Operations...)
		mutated.Operations[i].State = DesktopCoverageGap
		if err := CheckDesktopActivationReady(mutated); err == nil {
			t.Fatalf("activation accepted a current gap at %s", mutated.Operations[i].Operation)
		}
		break
	}
	inactive := report
	inactive.DesktopActive = false
	if err := CheckDesktopActivationReady(inactive); err == nil {
		t.Fatal("activation accepted a report that is not active in the canonical lifecycle")
	}
}

func TestDesktopCoverageCertifiesEveryCurrentOperationWithTypedProof(t *testing.T) {
	report, err := DesktopCoverageSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range report.Operations {
		switch row.State {
		case DesktopCoverageExempt:
			continue
		case DesktopCoverageLive:
		default:
			t.Errorf("%s is %s, want live or exempt", row.Operation, row.State)
			continue
		}
		if row.Route == "" || row.ResourceScope == "" || row.TypedInput == "" || row.TypedOutput == "" ||
			row.Preconditions == "" || row.Progress == "" || len(row.TestEvidence) == 0 {
			t.Errorf("certified operation lacks typed contract or test proof: %+v", row)
		}
	}
	exempt := map[ID]bool{
		ServerForeground: true, MCPHTTP: true, MCPStdio: true, TunnelForeground: true,
		IntegrationCFInstall: true, IntegrationCFUpdate: true, IntegrationCFRemove: true,
	}
	for _, row := range report.Operations {
		if exempt[row.Operation] && row.State != DesktopCoverageExempt {
			t.Errorf("%s must stay a Desktop exemption, got %s", row.Operation, row.State)
		}
	}
	if err := CheckDesktopCoverageEvidence(capabilityRepositoryRoot(t), report); err != nil {
		t.Fatal(err)
	}
}

func TestDesktopRestartIsCertifiedOnlyByCorrelatedGoOperationReceipt(t *testing.T) {
	report, err := DesktopCoverageSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range report.Operations {
		if row.Operation != RuntimeServiceRestart {
			continue
		}
		if row.State != DesktopCoverageLive || !strings.Contains(row.TypedOutput, "PID-only") ||
			!strings.Contains(row.Progress, "operation ID") {
			t.Fatalf("restart must be certified by the operation receipt, not a PID acknowledgement: %+v", row)
		}
		return
	}
	t.Fatal("restart capability missing from canonical desktop coverage")
}
