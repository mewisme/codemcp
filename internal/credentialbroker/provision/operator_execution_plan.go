package provision

type LinuxProvisioningStepKind string

const (
	StepCreatePrincipal  LinuxProvisioningStepKind = "create_dedicated_principal"
	StepVerifyPrincipal  LinuxProvisioningStepKind = "verify_dedicated_principal"
	StepCreateDirectory  LinuxProvisioningStepKind = "create_private_directory"
	StepVerifyDirectory  LinuxProvisioningStepKind = "verify_private_directory"
	StepReviewUnit       LinuxProvisioningStepKind = "review_root_owned_service_unit"
	StepReviewShutdown   LinuxProvisioningStepKind = "review_service_shutdown"
	StepPreserveArtifact LinuxProvisioningStepKind = "preserve_existing_artifact"
)

type LinuxProvisioningStep struct {
	Kind      LinuxProvisioningStepKind `json:"kind"`
	Target    string                    `json:"target"`
	Principal ExpectedPrincipal         `json:"principal,omitempty"`
	Mode      string                    `json:"mode,omitempty"`
}

type LinuxServiceUnit struct {
	Path             string `json:"path"`
	Present          bool   `json:"present"`
	MetadataVerified bool   `json:"metadata_verified"`
}

// LinuxProvisioningPlan is an operator-reviewed specification, not an executable
// script or a grant to change host identities, systemd units, or protected files.
type LinuxProvisioningPlan struct {
	Operation                Operation               `json:"operation"`
	Platform                 OperatorPlatform        `json:"platform"`
	ReadOnly                 bool                    `json:"read_only"`
	OperatorApprovalRequired bool                    `json:"operator_approval_required"`
	ExecutionSupported       bool                    `json:"execution_supported"`
	Unit                     LinuxServiceUnit        `json:"unit"`
	Steps                    []LinuxProvisioningStep `json:"steps"`
}

// BuildLinuxOperatorProvisioningPlan inspects the OS without mutating it. The
// resulting steps cannot be executed until trusted unit contents, binary
// identity, authorization, and privileged execution are implemented separately.
func BuildLinuxOperatorProvisioningPlan(req OperatorPreviewRequest) (LinuxProvisioningPlan, error) {
	if _, err := PreviewOperatorProvisioning(req); err != nil {
		return LinuxProvisioningPlan{}, err
	}
	return buildLinuxOperatorProvisioningPlan(req)
}
