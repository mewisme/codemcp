package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"

	"go.mewis.me/codemcp/internal/credentialbroker/provision"
)

var errProvisioningInspectionIncomplete = errors.New("broker provisioning prerequisites are not independently verified")

// Provisioning inspection is diagnostic only. It never returns a grant or a
// command to mutate OS principals, ACLs, databases, or protected keys.
type provisioningInspection struct {
	Operation             provision.Operation `json:"operation"`
	IdentityVerified      bool                `json:"identity_verified"`
	StorageVerified       bool                `json:"storage_verified"`
	PrerequisitesVerified bool                `json:"prerequisites_verified"`
	NativeWorkerReady     bool                `json:"native_worker_ready"`
	Blocker               string              `json:"blocker"`
}

func emitProvisioningInspection(ctx context.Context, out io.Writer, req provision.ReadinessRequest,
	verify func(provision.ReadinessRequest) (provision.ReadinessReport, error),
) error {
	report := provisioningInspection{Operation: req.Operation, Blocker: "unavailable"}
	var inspectionErr error
	if ctx == nil || verify == nil {
		inspectionErr = errProvisioningInspectionIncomplete
	} else if err := ctx.Err(); err != nil {
		inspectionErr = err
	} else {
		result, err := verify(req)
		switch {
		case ctx.Err() != nil:
			inspectionErr = ctx.Err()
		case err == nil && result.PrerequisitesVerified && !result.NativeWorkerReady && result.Operation == req.Operation:
			report.IdentityVerified = result.IdentityVerified
			report.StorageVerified = result.StorageVerified
			report.PrerequisitesVerified = result.IdentityVerified && result.StorageVerified
			report.Blocker = "operator_provisioning_not_executed"
		case errors.Is(err, provision.ErrInspectionAcknowledgementRequired):
			report.Blocker = "inspection_acknowledgement_required"
		case errors.Is(err, provision.ErrIdentity), errors.Is(err, provision.ErrUnsafePath):
			report.Blocker = "identity_or_ownership_unverified"
		case errors.Is(err, provision.ErrUnsupported):
			report.Blocker = "unsupported_platform"
		case errors.Is(err, provision.ErrUnprovisioned):
			report.Blocker = "storage_unprovisioned"
		case errors.Is(err, provision.ErrIncompatible):
			report.Blocker = "storage_incompatible"
		default:
			report.Blocker = "unavailable"
		}
		if inspectionErr == nil && !report.PrerequisitesVerified {
			inspectionErr = errProvisioningInspectionIncomplete
		}
	}
	if err := json.NewEncoder(out).Encode(report); err != nil {
		return err
	}
	return inspectionErr
}
