package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func TestBrokerDiagnosticNeverClaimsProtectedWorkerReady(t *testing.T) {
	tests := []struct {
		name      string
		status    credentialbroker.Status
		queryErr  error
		transport string
		blocker   string
		failed    bool
	}{
		{name: "status only", status: credentialbroker.Status{Version: credentialbroker.ProtocolVersion, State: credentialbroker.StatusNotReady}, transport: "status_only", blocker: "worker_grant_unavailable"},
		{name: "forged ready", status: credentialbroker.Status{Version: credentialbroker.ProtocolVersion, State: "READY"}, transport: "offline", blocker: "protocol_rejected", failed: true},
		{name: "identity denied", queryErr: credentialbroker.ErrIdentity, transport: "offline", blocker: "identity_unverified", failed: true},
		{name: "unsupported OS", queryErr: credentialbroker.ErrUnsupported, transport: "offline", blocker: "unsupported_platform", failed: true},
		{name: "invalid protocol", queryErr: credentialbroker.ErrProtocol, transport: "offline", blocker: "protocol_rejected", failed: true},
		{name: "unavailable endpoint", queryErr: errors.New("private socket path"), transport: "offline", blocker: "unavailable", failed: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var output bytes.Buffer
			err := emitBrokerDiagnostic(context.Background(), &output, credentialbroker.Config{}, func(context.Context, credentialbroker.Config) (credentialbroker.Status, error) {
				return tc.status, tc.queryErr
			})
			if tc.failed != (err != nil) {
				t.Fatalf("incorrect error result: %v", err)
			}
			var report brokerDiagnostic
			if decodeErr := json.Unmarshal(output.Bytes(), &report); decodeErr != nil {
				t.Fatal(decodeErr)
			}
			if report.Transport != tc.transport || report.Blocker != tc.blocker || report.ProtocolVersion != credentialbroker.ProtocolVersion || report.NativeWorkerReady || report.ProtectedCredentialsReady {
				t.Fatalf("incorrect nonsecret readiness report: %+v", report)
			}
			if bytes.Contains(output.Bytes(), []byte("private socket path")) {
				t.Fatal("diagnostic leaked private transport error")
			}
		})
	}
}

func TestBrokerDiagnosticRejectsMissingContextOrProbe(t *testing.T) {
	var output bytes.Buffer
	if err := emitBrokerDiagnostic(context.Background(), &output, credentialbroker.Config{}, nil); !errors.Is(err, errDiagnosticUnavailable) {
		t.Fatalf("nil probe passed: %v", err)
	}
	if err := run(context.Background(), []string{"--diagnose", "--status"}); err == nil {
		t.Fatal("diagnostics and status were combined")
	}
	if err := run(context.Background(), []string{"--diagnose", "--verify-storage"}); err == nil {
		t.Fatal("diagnostics and storage verification were combined")
	}
	if err := run(context.Background(), []string{"--diagnose", "--key-file", "/tmp/broker-private"}); err == nil {
		t.Fatal("diagnostics accepted protected key paths")
	}
}

func TestBrokerDiagnosticRejectsStatusAfterCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var output bytes.Buffer
	err := emitBrokerDiagnostic(ctx, &output, credentialbroker.Config{}, func(context.Context, credentialbroker.Config) (credentialbroker.Status, error) {
		cancel()
		return credentialbroker.Status{Version: credentialbroker.ProtocolVersion, State: credentialbroker.StatusNotReady}, nil
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled status was accepted: %v", err)
	}
	var result brokerDiagnostic
	if err := json.Unmarshal(output.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result.Transport != "offline" || result.NativeWorkerReady || result.ProtectedCredentialsReady {
		t.Fatalf("canceled status reported readiness: %+v", result)
	}
}
