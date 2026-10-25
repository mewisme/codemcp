package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

var errDiagnosticUnavailable = errors.New("protected broker transport or identity cannot be verified")

type brokerDiagnostic struct {
	ProtocolVersion           int    `json:"protocol_version"`
	Transport                 string `json:"transport"`
	Blocker                   string `json:"blocker"`
	ProtectedCredentialsReady bool   `json:"protected_credentials_ready"`
	NativeWorkerReady         bool   `json:"native_worker_ready"`
}

func emitBrokerDiagnostic(ctx context.Context, output io.Writer, cfg credentialbroker.Config, query func(context.Context, credentialbroker.Config) (credentialbroker.Status, error)) error {
	report := brokerDiagnostic{ProtocolVersion: credentialbroker.ProtocolVersion, Transport: "offline", Blocker: "unavailable"}
	var checkErr error
	if ctx == nil || query == nil {
		checkErr = errDiagnosticUnavailable
	} else if err := ctx.Err(); err != nil {
		checkErr = err
	} else {
		status, err := query(ctx, cfg)
		switch {
		case errors.Is(err, credentialbroker.ErrIdentity):
			report.Blocker = "identity_unverified"
			checkErr = errDiagnosticUnavailable
		case errors.Is(err, credentialbroker.ErrUnsupported):
			report.Blocker = "unsupported_platform"
			checkErr = errDiagnosticUnavailable
		case errors.Is(err, credentialbroker.ErrProtocol):
			report.Blocker = "protocol_rejected"
			checkErr = errDiagnosticUnavailable
		case err != nil:
			checkErr = errDiagnosticUnavailable
		case ctx.Err() != nil:
			checkErr = ctx.Err()
		case status.Version != credentialbroker.ProtocolVersion || status.State != credentialbroker.StatusNotReady:
			report.Blocker = "protocol_rejected"
			checkErr = errDiagnosticUnavailable
		default:
			report.Transport = "status_only"
			report.Blocker = "worker_grant_unavailable"
		}
	}
	if err := json.NewEncoder(output).Encode(report); err != nil {
		return err
	}
	return checkErr
}
