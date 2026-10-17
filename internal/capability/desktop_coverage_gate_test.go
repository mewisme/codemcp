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
