package capability

import (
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
	if counts.OperationsGap == 0 || counts.NativeGap == 0 || counts.UIEntryGap == 0 {
		t.Fatalf("premature Desktop activation or incomplete gap ledger: %+v", counts)
	}
	if err := CheckDesktopActivationReady(report); err == nil || !strings.Contains(err.Error(), "unproven") {
		t.Fatalf("accepted incomplete Desktop parity: %v", err)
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
`)
	if !desktopTestCaseDeclared("coverage_test.go", "TestReal", source) ||
		desktopTestCaseDeclared("coverage_test.go", "TestFake", source) {
		t.Fatal("Go test proof must resolve a real exported test function")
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

func TestDesktopParityProofDisallowsFalseActivationEvenWhenCanonicalGapsHidden(t *testing.T) {
	report, err := DesktopCoverageSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	mutated := report
	mutated.DesktopActive = true
	for i := range mutated.Operations {
		if mutated.Operations[i].State == DesktopCoverageGap {
			mutated.Operations[i].State = DesktopCoverageLive
			mutated.Operations[i].TestEvidence = []string{"desktop/src/operator/prompt-manager/manager.test.tsx#Prompt Manager Go scope and Preview"}
		}
	}
	if err := CheckDesktopActivationReady(mutated); err == nil {
		t.Fatal("accepted fabricated live evidence and incomplete native/UI activation")
	}
}

func TestDesktopCoverageCertifiesOnlyReviewedDesktopOperations(t *testing.T) {
	report, err := DesktopCoverageSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	expected := map[ID]string{
		PromptList:         "/prompts",
		PromptGet:          "/prompts",
		PromptCreate:       "/prompts",
		PromptUpdate:       "/prompts",
		PromptDelete:       "/prompts",
		SkillInventoryList: "/prompts",
		DoctorRead:         "/runtime",
		ToolInventoryRead:  "/runtime",
		RuntimeServiceList: "/runtime",
		TelemetryStatus:    "/runtime",
		NotificationStatus: "/runtime",
	}
	for _, row := range report.Operations {
		route, ok := expected[row.Operation]
		if !ok {
			if row.State == DesktopCoverageLive {
				t.Errorf("unexpected Desktop parity certification without reviewed proof: %s", row.Operation)
			}
			continue
		}
		if row.State != DesktopCoverageLive || row.Route != route {
			t.Errorf("%s reviewed operation state=%s route=%s, want live %s", row.Operation, row.State, row.Route, route)
		}
		if row.State == DesktopCoverageLive {
			if row.ResourceScope == "" || row.TypedInput == "" || row.TypedOutput == "" ||
				row.Preconditions == "" || len(row.TestEvidence) < 2 {
				t.Fatalf("certified operation lacks typed contract or test proof: %+v", row)
			}
		}
		delete(expected, row.Operation)
	}
	if len(expected) != 0 {
		t.Fatalf("missing reviewed Desktop operations: %v", expected)
	}
	if err := CheckDesktopCoverageEvidence(capabilityRepositoryRoot(t), report); err != nil {
		t.Fatal(err)
	}
}

func TestDesktopRestartRequiresCorrelatedGoTerminalProof(t *testing.T) {
	report, err := DesktopCoverageSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range report.Operations {
		if row.Operation != RuntimeServiceRestart {
			continue
		}
		if row.State != DesktopCoverageGap ||
			!strings.Contains(row.TypedOutput, "ACK only") ||
			!strings.Contains(row.Progress, "operation ID") ||
			!strings.Contains(row.Reason, "legacy /services/restart") {
			t.Fatalf("unproven restart was improperly certified as a terminal result: %+v", row)
		}
		return
	}
	t.Fatal("restart capability missing from canonical desktop coverage")
}
