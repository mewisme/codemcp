package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/provision"
)

func TestProvisioningInspectionReportsPrerequisitesWithoutGrant(t *testing.T) {
	for _, operation := range []provision.Operation{provision.Install, provision.Repair, provision.Uninstall} {
		t.Run(string(operation), func(t *testing.T) {
			var output bytes.Buffer
			req := provision.ReadinessRequest{Operation: operation, InspectionAcknowledged: true}
			err := emitProvisioningInspection(context.Background(), &output, req,
				func(actual provision.ReadinessRequest) (provision.ReadinessReport, error) {
					if actual.Operation != operation || !actual.InspectionAcknowledged {
						t.Fatalf("wrong diagnostic request: %+v", actual)
					}
					return provision.ReadinessReport{Operation: operation, IdentityVerified: true,
						StorageVerified: true, PrerequisitesVerified: true}, nil
				})
			if err != nil {
				t.Fatal(err)
			}
			var report provisioningInspection
			if err := json.Unmarshal(output.Bytes(), &report); err != nil {
				t.Fatal(err)
			}
			if report.NativeWorkerReady || !report.PrerequisitesVerified || !report.IdentityVerified ||
				!report.StorageVerified || report.Blocker != "operator_provisioning_not_executed" {
				t.Fatalf("inspection promoted or denied incorrect state: %+v", report)
			}
		})
	}
}

func TestProvisioningInspectionFailsClosedAndRedactsErrors(t *testing.T) {
	for _, tc := range []struct {
		name    string
		err     error
		blocker string
	}{
		{"acknowledgement", provision.ErrInspectionAcknowledgementRequired, "inspection_acknowledgement_required"},
		{"identity", provision.ErrIdentity, "identity_or_ownership_unverified"},
		{"unsupported", provision.ErrUnsupported, "unsupported_platform"},
		{"unprovisioned", provision.ErrUnprovisioned, "storage_unprovisioned"},
		{"incompatible", provision.ErrIncompatible, "storage_incompatible"},
		{"private path", errors.New("/private/broker/key.bin should never be exposed"), "unavailable"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var output bytes.Buffer
			err := emitProvisioningInspection(context.Background(), &output,
				provision.ReadinessRequest{Operation: provision.Install},
				func(provision.ReadinessRequest) (provision.ReadinessReport, error) {
					return provision.ReadinessReport{Operation: provision.Install, IdentityVerified: true}, tc.err
				})
			if !errors.Is(err, errProvisioningInspectionIncomplete) {
				t.Fatalf("unsafe inspection accepted: %v", err)
			}
			var report provisioningInspection
			if err := json.Unmarshal(output.Bytes(), &report); err != nil {
				t.Fatal(err)
			}
			if report.Blocker != tc.blocker || report.PrerequisitesVerified || report.NativeWorkerReady ||
				strings.Contains(output.String(), "/private/broker") {
				t.Fatalf("unsafe diagnostic state: %+v", report)
			}
		})
	}
}

func TestProvisioningInspectionRejectsForgedNativeGrantAndCancellation(t *testing.T) {
	var output bytes.Buffer
	req := provision.ReadinessRequest{Operation: provision.Install}
	verify := func(provision.ReadinessRequest) (provision.ReadinessReport, error) {
		return provision.ReadinessReport{Operation: provision.Install, PrerequisitesVerified: true,
			IdentityVerified: true, StorageVerified: true, NativeWorkerReady: true}, nil
	}
	if err := emitProvisioningInspection(context.Background(), &output, req, verify); !errors.Is(err, errProvisioningInspectionIncomplete) {
		t.Fatalf("forged worker readiness was accepted: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	output.Reset()
	err := emitProvisioningInspection(ctx, &output, req, func(actual provision.ReadinessRequest) (provision.ReadinessReport, error) {
		cancel()
		return provision.ReadinessReport{Operation: actual.Operation, PrerequisitesVerified: true,
			IdentityVerified: true, StorageVerified: true}, nil
	})
	if !errors.Is(err, context.Canceled) || strings.Contains(output.String(), `"prerequisites_verified":true`) {
		t.Fatalf("in-flight cancellation authorized inspection: err=%v output=%s", err, output.String())
	}
}

func TestProvisioningInspectionCommandRejectsMixedAndImplicitModes(t *testing.T) {
	for _, args := range [][]string{
		{"--inspect-provisioning"},
		{"--provision-operation", "install"},
		{"--inspection-acknowledged"},
		{"--inspect-provisioning", "--provision-operation", "install", "--status"},
		{"--inspect-provisioning", "--provision-operation", "repair", "--verify-storage"},
		{"--inspect-provisioning", "--provision-operation", "uninstall", "--socket", "/tmp/injected.sock"},
	} {
		if err := run(context.Background(), args); err == nil {
			t.Fatalf("unsafe inspection CLI accepted: %v", args)
		}
	}
}
