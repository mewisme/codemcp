package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"

	"go.mewis.me/codemcp/internal/credentialbroker/winprovision"
)

var errWindowsWorkerUnavailable = errors.New("worker operations on Windows require independently verified service provisioning, grant issuance and native OS authority")

type windowsWorkerDiagnostic struct {
	Platform                     string   `json:"platform"`
	Transport                    string   `json:"transport"`
	BrokerServiceVerified        bool     `json:"broker_service_verified"`
	WorkerServiceVerified        bool     `json:"worker_service_verified"`
	ProtectedDirectoriesVerified bool     `json:"protected_directories_verified"`
	IndependentGrantIssuerReady  bool     `json:"independent_grant_issuer_ready"`
	NativeWorkerReady            bool     `json:"native_worker_ready"`
	ProtectedCredentialsReady    bool     `json:"protected_credentials_ready"`
	Blockers                     []string `json:"blockers"`
}

func summarizeWindowsWorkerProvisioning(preflight winprovision.PreflightReport) windowsWorkerDiagnostic {
	result := windowsWorkerDiagnostic{Platform: "windows", Transport: "inactive"}
	var keysVerified, journalVerified bool
	seen := make(map[string]bool)
	duplicates := make(map[string]bool)
	for _, check := range preflight.Observations {
		if seen[check.Resource.Name] {
			duplicates[check.Resource.Name] = true
			continue
		}
		seen[check.Resource.Name] = true
		if check.Error != "" {
			continue
		}
		state := check.State
		switch check.Resource.Name {
		case "CodeMCPCredentialBroker":
			result.BrokerServiceVerified = check.Resource.Kind == winprovision.Service && state.Exists && state.Managed &&
				state.OwnerVerified && state.DescriptorVerified && state.IdentityVerified && state.ImageVerified && state.PolicyMatched
		case "CodeMCPWorkerHelper":
			result.WorkerServiceVerified = check.Resource.Kind == winprovision.Service && state.Exists && state.Managed &&
				state.OwnerVerified && state.DescriptorVerified && state.IdentityVerified && state.ImageVerified && state.PolicyMatched
		case `C:\ProgramData\CodeMCP\broker\keys`:
			keysVerified = check.Resource.Kind == winprovision.ProtectedDirectory && state.Exists && state.Managed &&
				state.OwnerVerified && state.DescriptorVerified && state.IdentityVerified && state.PolicyMatched
		case `C:\ProgramData\CodeMCP\broker\journal`:
			journalVerified = check.Resource.Kind == winprovision.ProtectedDirectory && state.Exists && state.Managed &&
				state.OwnerVerified && state.DescriptorVerified && state.IdentityVerified && state.PolicyMatched
		}
	}
	if duplicates["CodeMCPCredentialBroker"] {
		result.BrokerServiceVerified = false
	}
	if duplicates["CodeMCPWorkerHelper"] {
		result.WorkerServiceVerified = false
	}
	if duplicates[`C:\ProgramData\CodeMCP\broker\keys`] {
		keysVerified = false
	}
	if duplicates[`C:\ProgramData\CodeMCP\broker\journal`] {
		journalVerified = false
	}
	result.ProtectedDirectoriesVerified = keysVerified && journalVerified
	if !result.BrokerServiceVerified || !result.WorkerServiceVerified {
		result.Blockers = append(result.Blockers, "service_identity_or_provenance_unverified")
	}
	if !result.ProtectedDirectoriesVerified {
		result.Blockers = append(result.Blockers, "protected_storage_unverified")
	}
	result.Blockers = append(result.Blockers, "independent_grant_issuer_unavailable", "native_worker_authority_unavailable")
	return result
}

func emitWindowsWorkerDiagnostic(ctx context.Context, output io.Writer, inspect func(context.Context) (winprovision.PreflightReport, error)) error {
	if output == nil {
		return errWindowsWorkerUnavailable
	}
	result := summarizeWindowsWorkerProvisioning(winprovision.PreflightReport{})
	var checkErr error = errWindowsWorkerUnavailable
	if ctx == nil || inspect == nil {
		result.Blockers = append(result.Blockers, "inspection_unavailable")
	} else if err := ctx.Err(); err != nil {
		checkErr = err
		result.Blockers = append(result.Blockers, "inspection_cancelled")
	} else {
		preflight, err := inspect(ctx)
		result = summarizeWindowsWorkerProvisioning(preflight)
		if ctx.Err() != nil {
			checkErr = ctx.Err()
			result.Blockers = append(result.Blockers, "inspection_cancelled")
		} else if err != nil {
			result.Blockers = append(result.Blockers, "inspection_unavailable")
		}
	}
	if err := json.NewEncoder(output).Encode(result); err != nil {
		return err
	}
	return checkErr
}
