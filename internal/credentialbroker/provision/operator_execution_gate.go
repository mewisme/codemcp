package provision

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
)

var (
	ErrOperatorIntent  = errors.New("credential broker provisioning: verified operator intent required")
	ErrAdminCapability = errors.New("credential broker provisioning: privileged executor unavailable")
	ErrPlanChanged     = errors.New("credential broker provisioning: plan changed since operator review")
)

type LinuxExecutionIntent struct {
	Operation        Operation `json:"operation"`
	PlanSHA256       string    `json:"plan_sha256"`
	OperatorVerified bool      `json:"operator_verified"`
}

type LinuxExecutionRequest struct {
	Intent LinuxExecutionIntent `json:"intent"`
	DryRun bool                 `json:"dry_run"`
}

type LinuxExecutionResult struct {
	Operation     Operation               `json:"operation"`
	PlanSHA256    string                  `json:"plan_sha256"`
	DryRun        bool                    `json:"dry_run"`
	Executed      bool                    `json:"executed"`
	AdminRequired bool                    `json:"admin_required"`
	Diagnostics   []string                `json:"diagnostics"`
	Steps         []LinuxProvisioningStep `json:"steps"`
}

// LinuxProvisioningDigest fingerprints the entire inspected proposal, including
// protective retention steps. It is not a signature or independent authorization.
func LinuxProvisioningDigest(plan LinuxProvisioningPlan) (string, error) {
	b, err := json.Marshal(plan)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:]), nil
}

// EvaluateLinuxProvisioningExecution produces a deterministic bounded operation
// sequence. It never elevates privilege, modifies the host, or claims readiness.
// Privileged execution requires a separately audited backend with explicit authority.
func EvaluateLinuxProvisioningExecution(plan LinuxProvisioningPlan, req LinuxExecutionRequest) (LinuxExecutionResult, error) {
	result := LinuxExecutionResult{
		Operation: plan.Operation, DryRun: req.DryRun, AdminRequired: true,
		Diagnostics: []string{"root-managed principals, filesystem ownership and systemd lifecycle require an independently authorized privileged executor"},
	}
	if plan.Operation != Install && plan.Operation != Repair && plan.Operation != Uninstall {
		return result, ErrUnsupported
	}
	if plan.Platform != PlatformLinux && plan.Platform != PlatformWSL {
		return result, ErrUnsupported
	}
	if !plan.ReadOnly || !plan.OperatorApprovalRequired || plan.ExecutionSupported {
		return result, ErrOperatorIntent
	}
	if len(plan.Steps) == 0 || plan.Unit.Path != "/etc/systemd/system/codemcp-credential-broker.service" {
		return result, ErrUnsafePath
	}
	digest, err := LinuxProvisioningDigest(plan)
	if err != nil {
		return result, err
	}
	result.PlanSHA256 = digest
	if !req.Intent.OperatorVerified || req.Intent.Operation != plan.Operation || req.Intent.PlanSHA256 != digest {
		return result, ErrOperatorIntent
	}
	seenBrokerUnit, seenRetention := false, 0
	for _, step := range plan.Steps {
		if !canonicalOperatorPath(step.Target) && step.Kind != StepCreatePrincipal && step.Kind != StepVerifyPrincipal && step.Kind != StepReviewSocketGroup {
			return result, ErrUnsafePath
		}
		switch step.Kind {
		case StepCreatePrincipal, StepVerifyPrincipal:
			if !validServiceAccount(step.Target) || step.Target != step.Principal.Account || step.Principal.UID <= 0 || step.Principal.GID <= 0 {
				return result, ErrIdentity
			}
		case StepCreateDirectory, StepVerifyDirectory:
			if step.Mode != "0700" && step.Mode != "02710" && !matchesHelperDirectoryStep(plan.WorkerHelper, step) {
				return result, ErrUnsafePath
			}
			if !approvedProvisionDirectory(step.Target) {
				return result, ErrUnsafePath
			}
		case StepReviewUnit, StepReviewShutdown:
			if step.Target != plan.Unit.Path && (plan.WorkerHelper == nil || step.Target != plan.WorkerHelper.Unit.Path) {
				return result, ErrUnsafePath
			}
			if step.Target == plan.Unit.Path {
				seenBrokerUnit = true
			}
		case StepReviewSocket:
			if !approvedProvisionDirectoryPath(step.Target) {
				return result, ErrUnsafePath
			}
		case StepReviewSocketGroup:
			if !validServiceAccount(step.Group) || step.Target != step.Group || step.GroupGID <= 0 {
				return result, ErrIdentity
			}
		case StepReviewCgroup:
			if plan.WorkerHelper == nil || plan.WorkerHelper.Process == nil ||
				plan.WorkerHelper.Process.Config.Validate() != nil || step.Target != plan.WorkerHelper.Process.Config.CgroupRoot ||
				step.Principal != (ExpectedPrincipal{Account: "root"}) || step.Mode != "" || step.Group != "" || step.GroupGID != 0 {
				return result, ErrUnsafePath
			}
		case StepPreserveArtifact:
			if !approvedProvisionArtifact(step.Target) {
				return result, ErrUnsafePath
			}
			seenRetention++
		default:
			return result, fmt.Errorf("%w: unknown step %q", ErrUnsupported, step.Kind)
		}
	}
	if !seenBrokerUnit || seenRetention != 4 {
		return result, ErrUnsafePath
	}
	result.Steps = append([]LinuxProvisioningStep(nil), plan.Steps...)
	if req.DryRun {
		result.Diagnostics = append(result.Diagnostics, "dry-run only: no principals, units, services, sockets, or protected data changed")
		return result, nil
	}
	return result, ErrAdminCapability
}

func matchesHelperDirectoryStep(helper *LinuxWorkerHelperReview, step LinuxProvisioningStep) bool {
	if helper == nil || !validServiceAccount(step.Group) || step.GroupGID <= 0 {
		return false
	}
	switch step.Mode {
	case "0710":
		return step.Target == helper.SocketDirectory && step.Principal == (ExpectedPrincipal{Account: "root"})
	case "0711":
		return step.Target == helper.StagingParent && validServiceAccount(step.Principal.Account) &&
			step.Principal.UID > 0 && step.Principal.GID > 0 && step.Principal.GID != step.GroupGID
	default:
		return false
	}
}

func approvedProvisionDirectory(path string) bool {
	if !canonicalOperatorPath(path) {
		return false
	}
	for _, prefix := range []string{"/run/codemcp/", "/var/lib/codemcp/"} {
		if len(path) > len(prefix) && path[:len(prefix)] == prefix {
			return true
		}
	}
	return false
}

func approvedProvisionDirectoryPath(path string) bool {
	return approvedProvisionDirectory(path)
}

func approvedProvisionArtifact(path string) bool {
	return approvedProvisionDirectory(path)
}
