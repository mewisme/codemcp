package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/winprovision"
)

func trustedWindowsWorkerObservation(kind winprovision.Kind, name string) winprovision.Inspection {
	return winprovision.Inspection{Resource: winprovision.Resource{Kind: kind, Name: name}, State: winprovision.Observation{
		Exists: true, SafeAncestors: true, Managed: true, OwnerVerified: true,
		DescriptorVerified: true, IdentityVerified: true, ImageVerified: true, PolicyMatched: true,
	}}
}

func trustedWindowsWorkerPreflight() winprovision.PreflightReport {
	return winprovision.PreflightReport{Ready: true, Observations: []winprovision.Inspection{
		trustedWindowsWorkerObservation(winprovision.ProtectedDirectory, `C:\ProgramData\CodeMCP\broker\keys`),
		trustedWindowsWorkerObservation(winprovision.ProtectedDirectory, `C:\ProgramData\CodeMCP\broker\journal`),
		trustedWindowsWorkerObservation(winprovision.Service, "CodeMCPCredentialBroker"),
		trustedWindowsWorkerObservation(winprovision.Service, "CodeMCPWorkerHelper"),
	}}
}

func TestWindowsWorkerDiagnosticNeverAdvertisesReadiness(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, tc := range []struct {
		name                    string
		mutate                  func(*winprovision.PreflightReport)
		broker, worker, storage bool
	}{
		{name: "all observations valid", broker: true, worker: true, storage: true},
		{name: "missing worker", mutate: func(r *winprovision.PreflightReport) { r.Observations = r.Observations[:3] }, broker: true, storage: true},
		{name: "unverified broker identity", mutate: func(r *winprovision.PreflightReport) { r.Observations[2].State.IdentityVerified = false }, worker: true, storage: true},
		{name: "unmanaged service", mutate: func(r *winprovision.PreflightReport) { r.Observations[3].State.Managed = false }, broker: true, storage: true},
		{name: "duplicate broker service", mutate: func(r *winprovision.PreflightReport) {
			r.Observations = append(r.Observations, r.Observations[2])
		}, worker: true, storage: true},
		{name: "missing journal", mutate: func(r *winprovision.PreflightReport) {
			r.Observations = append(r.Observations[:1], r.Observations[2:]...)
		}, broker: true, worker: true},
		{name: "duplicate key directory", mutate: func(r *winprovision.PreflightReport) { r.Observations[1] = r.Observations[0] }, broker: true, worker: true},
		{name: "inspection error redacted", mutate: func(r *winprovision.PreflightReport) { r.Observations[0].Error = "secret path marker" }, broker: true, worker: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			preflight := trustedWindowsWorkerPreflight()
			if tc.mutate != nil {
				tc.mutate(&preflight)
			}
			var output bytes.Buffer
			err := emitWindowsWorkerDiagnostic(context.Background(), &output, func(context.Context) (winprovision.PreflightReport, error) { return preflight, nil })
			if !errors.Is(err, errWindowsWorkerUnavailable) {
				t.Fatalf("unexpected result: %v", err)
			}
			var result windowsWorkerDiagnostic
			if err := json.Unmarshal(output.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			if result.Platform != "windows" || result.Transport != "inactive" || result.NativeWorkerReady || result.ProtectedCredentialsReady || result.IndependentGrantIssuerReady ||
				result.BrokerServiceVerified != tc.broker || result.WorkerServiceVerified != tc.worker || result.ProtectedDirectoriesVerified != tc.storage {
				t.Fatalf("incorrect worker diagnostic: %+v", result)
			}
			if !strings.Contains(strings.Join(result.Blockers, ","), "native_worker_authority_unavailable") || bytes.Contains(output.Bytes(), []byte("secret path marker")) {
				t.Fatalf("untrusted diagnostic: %s", output.String())
			}
		})
	}
}

func TestWindowsWorkerDiagnosticMissingProbeAndCancellation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	var output bytes.Buffer
	//lint:ignore SA1012 Verify rejection of a missing diagnostic context.
	if err := emitWindowsWorkerDiagnostic(nil, &output, nil); !errors.Is(err, errWindowsWorkerUnavailable) || !bytes.Contains(output.Bytes(), []byte("inspection_unavailable")) {
		t.Fatalf("missing probe not rejected: %v %s", err, output.String())
	}
	output.Reset()
	ctx, cancel := context.WithCancel(context.Background())
	if err := emitWindowsWorkerDiagnostic(ctx, &output, func(context.Context) (winprovision.PreflightReport, error) {
		cancel()
		return trustedWindowsWorkerPreflight(), nil
	}); !errors.Is(err, context.Canceled) || !bytes.Contains(output.Bytes(), []byte("inspection_cancelled")) {
		t.Fatalf("cancelled probe succeeded: %v %s", err, output.String())
	}
	output.Reset()
	if err := emitWindowsWorkerDiagnostic(context.Background(), &output, func(context.Context) (winprovision.PreflightReport, error) {
		return winprovision.PreflightReport{}, errors.New("sensitive path")
	}); !errors.Is(err, errWindowsWorkerUnavailable) || !bytes.Contains(output.Bytes(), []byte("inspection_unavailable")) || bytes.Contains(output.Bytes(), []byte("sensitive path")) {
		t.Fatalf("failed probe leaked error or claimed readiness: %v %s", err, output.String())
	}
}
