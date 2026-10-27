package provision

import "go.mewis.me/codemcp/internal/credentialbroker/worker"

const linuxBrokerServiceUnit = "/etc/systemd/system/codemcp-credential-broker.service"

type LinuxProvisioningStepKind string

const (
	StepCreatePrincipal   LinuxProvisioningStepKind = "create_dedicated_principal"
	StepVerifyPrincipal   LinuxProvisioningStepKind = "verify_dedicated_principal"
	StepCreateDirectory   LinuxProvisioningStepKind = "create_private_directory"
	StepVerifyDirectory   LinuxProvisioningStepKind = "verify_private_directory"
	StepReviewUnit        LinuxProvisioningStepKind = "review_root_owned_service_unit"
	StepReviewShutdown    LinuxProvisioningStepKind = "review_service_shutdown"
	StepPreserveArtifact  LinuxProvisioningStepKind = "preserve_existing_artifact"
	StepReviewSocketGroup LinuxProvisioningStepKind = "review_socket_access_group"
	StepReviewSocket      LinuxProvisioningStepKind = "review_unix_socket_endpoint"
	StepReviewCgroup      LinuxProvisioningStepKind = "review_worker_cgroup_delegation"
)

type LinuxProvisioningStep struct {
	Kind      LinuxProvisioningStepKind `json:"kind"`
	Target    string                    `json:"target"`
	Principal ExpectedPrincipal         `json:"principal,omitempty"`
	Mode      string                    `json:"mode,omitempty"`
	Group     string                    `json:"group,omitempty"`
	GroupGID  int                       `json:"group_gid,omitempty"`
}

type LinuxServiceUnit struct {
	runtimePolicy        *worker.LinuxBrokerPolicy
	Path                 string            `json:"path"`
	Present              bool              `json:"present"`
	MetadataVerified     bool              `json:"metadata_verified"`
	ContentVerified      bool              `json:"content_verified"`
	BinaryVerified       bool              `json:"binary_verified"`
	PolicyOriginVerified bool              `json:"policy_origin_verified"`
	PolicyPath           string            `json:"policy_path"`
	EffectiveVerified    bool              `json:"effective_verified"`
	VerificationBlocker  string            `json:"verification_blocker"`
	RequiredDirectives   map[string]string `json:"required_directives"`
	ExpectedBinarySHA256 string            `json:"expected_binary_sha256,omitempty"`
	ExpectedConfigSHA256 string            `json:"expected_config_sha256,omitempty"`
	ConfigVerified       bool              `json:"config_verified"`
}

type LinuxSocketInspection struct {
	GroupPresent                 bool   `json:"group_present"`
	ControllerMembershipVerified bool   `json:"controller_membership_verified"`
	WorkerExclusionVerified      bool   `json:"worker_exclusion_verified"`
	DirectoryPresent             bool   `json:"directory_present"`
	DirectoryVerified            bool   `json:"directory_verified"`
	EndpointPresent              bool   `json:"endpoint_present"`
	EndpointVerified             bool   `json:"endpoint_verified"`
	VerificationBlocker          string `json:"verification_blocker"`
}

type LinuxWorkerHelperPolicy struct {
	ExecStart       string                               `json:"exec_start"`
	SHA256          string                               `json:"sha256"`
	ConfigSHA256    string                               `json:"config_sha256"`
	SocketPath      string                               `json:"socket_path"`
	ReplayDirectory string                               `json:"replay_directory"`
	StagingParent   string                               `json:"staging_parent"`
	LeaseDirectory  string                               `json:"lease_directory"`
	Process         *worker.LinuxProcessSupervisorConfig `json:"process,omitempty"`
}

type LinuxWorkerProcessReview struct {
	Config                  worker.LinuxProcessSupervisorConfig `json:"config"`
	StateDirectoryVerified  bool                                `json:"state_directory_verified"`
	CgroupMetadataVerified  bool                                `json:"cgroup_metadata_verified"`
	EffectiveUnitVerified   bool                                `json:"effective_unit_verified"`
	MountNamespaceVerified  bool                                `json:"mount_namespace_verified"`
	KernelAuthorityVerified bool                                `json:"kernel_authority_verified"`
}

type LinuxWorkerHelperReview struct {
	Unit                    LinuxServiceUnit          `json:"unit"`
	ExpectedConfigSHA256    string                    `json:"expected_config_sha256"`
	SocketDirectory         string                    `json:"socket_directory"`
	SocketDirectoryVerified bool                      `json:"socket_directory_verified"`
	SocketPath              string                    `json:"socket_path"`
	SocketVerified          bool                      `json:"socket_verified"`
	ReplayDirectory         string                    `json:"replay_directory"`
	ReplayDirectoryVerified bool                      `json:"replay_directory_verified"`
	StagingParent           string                    `json:"staging_parent"`
	StagingParentVerified   bool                      `json:"staging_parent_verified"`
	LeaseDirectory          string                    `json:"lease_directory"`
	LeaseDirectoryVerified  bool                      `json:"lease_directory_verified"`
	ConfigVerified          bool                      `json:"config_verified"`
	EffectiveVerified       bool                      `json:"effective_verified"`
	VerificationBlocker     string                    `json:"verification_blocker"`
	Process                 *LinuxWorkerProcessReview `json:"process,omitempty"`
}

// LinuxBrokerServicePolicy is an executable and runtime policy identity
// supplied by a trusted operator. Caller-supplied policy cannot attest its origin.
type LinuxBrokerServicePolicy struct {
	ExecStart    string `json:"exec_start"`
	SHA256       string `json:"sha256"`
	ConfigSHA256 string `json:"config_sha256,omitempty"`
}

// LinuxProvisioningPlan is an operator-reviewed specification, not an executable
// script or a grant to change host identities, systemd units, or protected files.
type LinuxProvisioningPlan struct {
	Operation                Operation                `json:"operation"`
	Platform                 OperatorPlatform         `json:"platform"`
	ReadOnly                 bool                     `json:"read_only"`
	OperatorApprovalRequired bool                     `json:"operator_approval_required"`
	ExecutionSupported       bool                     `json:"execution_supported"`
	Unit                     LinuxServiceUnit         `json:"unit"`
	SocketAccess             *LinuxSocketInspection   `json:"socket_access,omitempty"`
	WorkerHelper             *LinuxWorkerHelperReview `json:"worker_helper,omitempty"`
	Steps                    []LinuxProvisioningStep  `json:"steps"`
}

// BuildLinuxOperatorProvisioningPlan inspects the OS without mutating it. The
// resulting steps cannot be executed; static review is not systemd runtime attestation.
func BuildLinuxOperatorProvisioningPlan(req OperatorPreviewRequest) (LinuxProvisioningPlan, error) {
	if _, err := PreviewOperatorProvisioning(req); err != nil {
		return LinuxProvisioningPlan{}, err
	}
	return buildLinuxOperatorProvisioningPlan(req)
}
