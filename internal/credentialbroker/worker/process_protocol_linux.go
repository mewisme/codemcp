//go:build linux

package worker

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"unicode/utf8"
)

const processWireVersion = 1

type processLaunchEnvelope struct {
	Version   int               `json:"version"`
	Operation Operation         `json:"operation"`
	Request   LaunchRequest     `json:"request"`
	Grant     SignedWorkerGrant `json:"grant"`
}

type processSessionControl struct {
	Version       int    `json:"version"`
	ExecutionID   string `json:"execution_id"`
	RequestDigest string `json:"request_digest"`
	Operation     string `json:"operation"`
}

type processSessionReply struct {
	Version          int    `json:"version"`
	ExecutionID      string `json:"execution_id"`
	RequestDigest    string `json:"request_digest"`
	State            string `json:"state"`
	ExitCode         int    `json:"exit_code"`
	CleanupConfirmed bool   `json:"cleanup_confirmed"`
}

func processSessionDigest(body []byte) string {
	hash := sha256.New()
	_, _ = hash.Write([]byte("codemcp/worker-process-session/v1\x00"))
	_, _ = hash.Write(body)
	return hex.EncodeToString(hash.Sum(nil))
}

func decodeProcessObject(body []byte, target any) error {
	trimmed := bytes.TrimSpace(body)
	if len(body) > processMaxPacketBytes || len(trimmed) == 0 || trimmed[0] != '{' || !utf8.Valid(body) ||
		rejectDuplicateHelperKeys(json.NewDecoder(bytes.NewReader(body)), 0) != nil {
		return ErrGrant
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if decoder.Decode(target) != nil || decoder.Decode(new(any)) != io.EOF {
		return ErrGrant
	}
	return nil
}

func decodeProcessLaunch(body []byte) (processLaunchEnvelope, error) {
	var envelope processLaunchEnvelope
	if err := decodeProcessObject(body, &envelope); err != nil {
		return envelope, err
	}
	req, proof := envelope.Request, envelope.Grant
	digest, err := LaunchRequestDigest(req)
	if err != nil || envelope.Version != processWireVersion || envelope.Operation != OperationLaunch ||
		proof.Version != signedWorkerGrantVersion || proof.Nonce != req.ExecutionID || !validSignedGrantScope(proof.Scope) {
		return processLaunchEnvelope{}, ErrGrant
	}
	r := req.Lease.Request
	expected := GrantScope{Operation: OperationLaunch, CommandDigest: digest, BrokerUID: proof.Scope.BrokerUID,
		ControllerUID: proof.Scope.ControllerUID, WorkspaceID: r.WorkspaceID, AttemptID: r.AttemptID,
		WorkspaceRoot: r.WorkspaceRoot, Root: r.Root, WorkerUID: r.WorkerUID, WorkerGID: r.WorkerGID}
	if proof.Scope != expected {
		return processLaunchEnvelope{}, ErrGrant
	}
	return envelope, nil
}

func processReply(envelope processLaunchEnvelope, digest, state string, code int, confirmed bool) processSessionReply {
	return processSessionReply{Version: processWireVersion, ExecutionID: envelope.Request.ExecutionID,
		RequestDigest: digest, State: state, ExitCode: code, CleanupConfirmed: confirmed}
}

func validProcessReply(reply processSessionReply, executionID, digest string) bool {
	if reply.Version != processWireVersion || reply.ExecutionID != executionID || reply.RequestDigest != digest ||
		reply.ExitCode < -1 || reply.ExitCode > 255 {
		return false
	}
	switch reply.State {
	case "started", "denied":
		return reply.ExitCode == -1 && !reply.CleanupConfirmed
	case "exited":
		return reply.CleanupConfirmed
	case "uncertain":
		return !reply.CleanupConfirmed
	default:
		return false
	}
}
