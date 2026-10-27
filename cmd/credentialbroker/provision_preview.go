package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"

	"go.mewis.me/codemcp/internal/credentialbroker/provision"
)

var errProvisioningPreviewUntrusted = errors.New("broker provisioning preview requires a read-only operator-reviewed manifest")

type provisioningPreview struct {
	provision.OperatorPreview
	OSReview                  provision.LinuxProvisioningPlan `json:"os_review"`
	OSReviewSHA256            string                          `json:"os_review_sha256"`
	ProtectedCredentialsReady bool                            `json:"protected_credentials_ready"`
	NativeWorkerReady         bool                            `json:"native_worker_ready"`
	PrivilegedChangesApplied  bool                            `json:"privileged_changes_applied"`
}

func emitProvisioningPreview(ctx context.Context, out io.Writer, req provision.OperatorPreviewRequest,
	preview func(provision.OperatorPreviewRequest) (provision.OperatorPreview, error),
	build func(provision.OperatorPreviewRequest) (provision.LinuxProvisioningPlan, error),
) error {
	if ctx == nil || out == nil || preview == nil || build == nil {
		return errProvisioningPreviewUntrusted
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	result, err := preview(req)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if !result.ReadOnly || !result.OperatorReviewRequired || result.Operation != req.Operation || result.Platform != req.Platform ||
		result.Principals != req.Principals || len(result.Actions) == 0 {
		return errProvisioningPreviewUntrusted
	}
	for _, action := range result.Actions {
		if action.Automatic {
			return errProvisioningPreviewUntrusted
		}
	}
	osReview, err := build(req)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if !osReview.ReadOnly || !osReview.OperatorApprovalRequired || osReview.ExecutionSupported ||
		osReview.Operation != req.Operation || osReview.Platform != req.Platform || len(osReview.Steps) == 0 {
		return errProvisioningPreviewUntrusted
	}
	if req.BrokerService.ConfigSHA256 != "" && (osReview.Unit.ExpectedConfigSHA256 != req.BrokerService.ConfigSHA256 ||
		osReview.Unit.RequiredDirectives["ExecStart"] != req.BrokerService.ExecStart+
			" --service-policy=/etc/codemcp/credential-broker/service.json") {
		return errProvisioningPreviewUntrusted
	}
	if req.WorkerHelper != nil {
		if osReview.WorkerHelper == nil ||
			osReview.WorkerHelper.SocketPath != req.WorkerHelper.SocketPath ||
			osReview.WorkerHelper.ReplayDirectory != req.WorkerHelper.ReplayDirectory ||
			osReview.WorkerHelper.StagingParent != req.WorkerHelper.StagingParent ||
			osReview.WorkerHelper.LeaseDirectory != req.WorkerHelper.LeaseDirectory ||
			osReview.WorkerHelper.Unit.ExpectedBinarySHA256 != req.WorkerHelper.SHA256 ||
			osReview.WorkerHelper.ExpectedConfigSHA256 != req.WorkerHelper.ConfigSHA256 ||
			osReview.WorkerHelper.Unit.RequiredDirectives["ExecStart"] !=
				req.WorkerHelper.ExecStart+" --policy=/etc/codemcp/worker-helper/service.json --serve" {
			return errProvisioningPreviewUntrusted
		}
		process := osReview.WorkerHelper.Process
		expected := req.WorkerHelper.Process
		if expected == nil && process != nil || expected != nil && (process == nil || !process.Config.Equal(*expected) ||
			process.KernelAuthorityVerified || process.MountNamespaceVerified || osReview.WorkerHelper.EffectiveVerified) {
			return errProvisioningPreviewUntrusted
		}
	} else if osReview.WorkerHelper != nil {
		return errProvisioningPreviewUntrusted
	}
	// A review digest fences accidental plan drift, but is not a grant or a
	// substitute for a privileged operator identity and signed authorization.
	digest, err := provision.LinuxProvisioningDigest(osReview)
	if err != nil {
		return errProvisioningPreviewUntrusted
	}
	return json.NewEncoder(out).Encode(provisioningPreview{OperatorPreview: result, OSReview: osReview, OSReviewSHA256: digest})
}
