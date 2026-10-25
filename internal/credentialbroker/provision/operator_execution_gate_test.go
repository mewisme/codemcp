package provision

import (
	"errors"
	"testing"
)

func TestLinuxExecutionGateRejectsUnverifiedAndChangedIntent(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	plan := LinuxProvisioningPlan{
		Operation: Install, Platform: PlatformLinux, ReadOnly: true, OperatorApprovalRequired: true,
		Unit: LinuxServiceUnit{Path: linuxBrokerServiceUnit},
		Steps: []LinuxProvisioningStep{
			{Kind: StepVerifyPrincipal, Target: "cm_broker", Principal: ExpectedPrincipal{Account: "cm_broker", UID: 31001, GID: 31001}},
			{Kind: StepReviewUnit, Target: linuxBrokerServiceUnit},
			{Kind: StepPreserveArtifact, Target: "/var/lib/codemcp/broker/key"},
			{Kind: StepPreserveArtifact, Target: "/var/lib/codemcp/broker/db"},
			{Kind: StepPreserveArtifact, Target: "/var/lib/codemcp/broker/db-wal"},
			{Kind: StepPreserveArtifact, Target: "/var/lib/codemcp/broker/db-shm"},
		},
	}
	digest, err := LinuxProvisioningDigest(plan)
	if err != nil {
		t.Fatal(err)
	}
	intent := LinuxExecutionIntent{Operation: Install, PlanSHA256: digest, OperatorVerified: true}
	if _, err := EvaluateLinuxProvisioningExecution(plan, LinuxExecutionRequest{Intent: intent, DryRun: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := EvaluateLinuxProvisioningExecution(plan, LinuxExecutionRequest{Intent: LinuxExecutionIntent{Operation: Install, PlanSHA256: digest}, DryRun: true}); !errors.Is(err, ErrOperatorIntent) {
		t.Fatalf("unverified intent accepted: %v", err)
	}
	plan.Steps[0].Principal.UID++
	if _, err := EvaluateLinuxProvisioningExecution(plan, LinuxExecutionRequest{Intent: intent, DryRun: true}); !errors.Is(err, ErrOperatorIntent) {
		t.Fatalf("stale approval accepted: %v", err)
	}
}

func TestLinuxExecutionGateNeverMutatesHost(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, op := range []Operation{Install, Repair, Uninstall} {
		plan := LinuxProvisioningPlan{
			Operation: op, Platform: PlatformWSL, ReadOnly: true, OperatorApprovalRequired: true,
			Unit: LinuxServiceUnit{Path: linuxBrokerServiceUnit},
			Steps: []LinuxProvisioningStep{
				{Kind: StepReviewShutdown, Target: linuxBrokerServiceUnit},
				{Kind: StepPreserveArtifact, Target: "/var/lib/codemcp/broker/key"},
				{Kind: StepPreserveArtifact, Target: "/var/lib/codemcp/broker/db"},
				{Kind: StepPreserveArtifact, Target: "/var/lib/codemcp/broker/db-wal"},
				{Kind: StepPreserveArtifact, Target: "/var/lib/codemcp/broker/db-shm"},
			},
		}
		digest, _ := LinuxProvisioningDigest(plan)
		req := LinuxExecutionRequest{Intent: LinuxExecutionIntent{Operation: op, PlanSHA256: digest, OperatorVerified: true}, DryRun: true}
		result, err := EvaluateLinuxProvisioningExecution(plan, req)
		if err != nil || result.Executed || !result.AdminRequired || len(result.Steps) != len(plan.Steps) {
			t.Fatalf("%s dry run: %+v %v", op, result, err)
		}
		req.DryRun = false
		result, err = EvaluateLinuxProvisioningExecution(plan, req)
		if !errors.Is(err, ErrAdminCapability) || result.Executed || len(result.Steps) != len(plan.Steps) {
			t.Fatalf("%s privileged request: %+v %v", op, result, err)
		}
		plan.Steps[0].Target = "/etc/passwd"
		digest, _ = LinuxProvisioningDigest(plan)
		req.Intent.PlanSHA256 = digest
		if _, err := EvaluateLinuxProvisioningExecution(plan, req); !errors.Is(err, ErrUnsafePath) {
			t.Fatalf("%s unsafe target accepted: %v", op, err)
		}
	}
}
