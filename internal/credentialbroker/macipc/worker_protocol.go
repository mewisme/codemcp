package macipc

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"time"

	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

const MaxWorkerFrameBytes = 64 << 10
const WorkerApplied = "APPLIED"

type WorkerRequest struct {
	Request Request                  `json:"request"`
	Lease   worker.RootLease         `json:"lease"`
	Grant   worker.SignedWorkerGrant `json:"grant"`
}

type WorkerResponse struct {
	Version       int                  `json:"version"`
	State         string               `json:"state"`
	Operation     string               `json:"operation"`
	Nonce         string               `json:"nonce"`
	RequestDigest string               `json:"request_digest"`
	AccessReport  *worker.AccessReport `json:"access_report,omitempty"`
	MAC           string               `json:"mac"`
}

func scopeForLease(lease worker.RootLease) Scope {
	r := lease.Request
	return Scope{WorkspaceID: r.WorkspaceID, AttemptID: r.AttemptID, WorkspaceRoot: r.WorkspaceRoot, Root: r.Root, WorkerUID: r.WorkerUID}
}

func workerMAC(domain string, value any, key []byte) string {
	data, _ := json.Marshal(value)
	m := hmac.New(sha256.New, key)
	m.Write([]byte("codemcp/mac-helper/" + domain + "/v1\x00"))
	m.Write(data)
	return hex.EncodeToString(m.Sum(nil))
}

func signWorkerRequest(req WorkerRequest, key []byte) string {
	req.Request.MAC = ""
	return workerMAC("worker-request", req, key)
}

func workerRequestDigest(req WorkerRequest) string {
	body, _ := json.Marshal(req)
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

func signWorkerResponse(resp WorkerResponse, key []byte) string {
	resp.MAC = ""
	return workerMAC("worker-response", resp, key)
}

func newWorkerRequest(cfg Config, lease worker.RootLease, grant worker.SignedWorkerGrant, key []byte) (WorkerRequest, error) {
	scope, err := workerScope(cfg, lease, grant.Scope.Operation)
	if err != nil || grant.Scope != scope {
		return WorkerRequest{}, ErrAuth
	}
	r, err := newRequest(scopeForLease(lease), key)
	if err != nil {
		return WorkerRequest{}, err
	}
	r.Operation = string(scope.Operation)
	req := WorkerRequest{Request: r, Lease: lease, Grant: grant}
	req.Request.MAC = signWorkerRequest(req, key)
	return req, nil
}

func validateWorkerRequest(cfg Config, req WorkerRequest, key []byte, now time.Time) (worker.GrantScope, error) {
	scope, err := workerScope(cfg, req.Lease, worker.Operation(req.Request.Operation))
	r := req.Request
	if err != nil || scope != req.Grant.Scope || r.Version != Version || r.Scope != scopeForLease(req.Lease) ||
		!validScope(r.Scope) || len(key) != 32 || len(r.Nonce) != 64 || r.IssuedAt < now.Unix()-int64(MaxNonceAge/time.Second) ||
		r.IssuedAt > now.Unix()+int64(MaxClockSkew/time.Second) || !equalMAC(r.MAC, signWorkerRequest(req, key)) {
		return worker.GrantScope{}, ErrAuth
	}
	nonce, err := hex.DecodeString(r.Nonce)
	if err != nil || len(nonce) != 32 || hex.EncodeToString(nonce) != r.Nonce {
		return worker.GrantScope{}, ErrAuth
	}
	return scope, nil
}

func executeWorkerRequest(ctx context.Context, cfg Config, req WorkerRequest, key []byte, grants worker.GrantAuthority, authority worker.OSAuthority, consume func(string) error) (WorkerResponse, error) {
	if ctx == nil || ctx.Err() != nil || grants == nil || authority == nil || consume == nil {
		return WorkerResponse{}, ErrAuth
	}
	scope, err := validateWorkerRequest(cfg, req, key, time.Now())
	if err != nil {
		return WorkerResponse{}, err
	}
	ctx = worker.WithSignedWorkerGrant(ctx, req.Grant)
	if grants.AuthorizeWorkerGrant(ctx, scope) != nil || consume(req.Request.Nonce) != nil || ctx.Err() != nil {
		return WorkerResponse{}, ErrAuth
	}
	response := WorkerResponse{Version: Version, State: WorkerApplied, Operation: req.Request.Operation, Nonce: req.Request.Nonce, RequestDigest: workerRequestDigest(req)}
	switch scope.Operation {
	case worker.OperationProvision:
		err = authority.ProvisionRoot(ctx, req.Lease)
	case worker.OperationRelease:
		err = authority.ReleaseRoot(ctx, req.Lease)
	case worker.OperationVerify:
		var report worker.AccessReport
		report, err = authority.InspectWorkerAccess(ctx, req.Lease, append([]string(nil), cfg.Worker.Config.OperatorConfigRoots...))
		if err == nil {
			err = worker.ValidateResourceAccess(cfg.Worker.Config, req.Lease, report)
		}
		response.AccessReport = &report
	default:
		return WorkerResponse{}, ErrAuth
	}
	if err != nil || ctx.Err() != nil {
		return WorkerResponse{}, ErrAuth
	}
	response.MAC = signWorkerResponse(response, key)
	return response, nil
}

func validWorkerResponse(cfg Config, resp WorkerResponse, req WorkerRequest, key []byte) bool {
	if len(key) != 32 || resp.Version != Version || resp.State != WorkerApplied || resp.Operation != req.Request.Operation ||
		resp.Nonce != req.Request.Nonce || resp.RequestDigest != workerRequestDigest(req) || !equalMAC(resp.MAC, signWorkerResponse(resp, key)) {
		return false
	}
	if worker.Operation(resp.Operation) == worker.OperationVerify {
		return cfg.Worker != nil && resp.AccessReport != nil && worker.ValidateResourceAccess(cfg.Worker.Config, req.Lease, *resp.AccessReport) == nil
	}
	return resp.AccessReport == nil && (worker.Operation(resp.Operation) == worker.OperationProvision || worker.Operation(resp.Operation) == worker.OperationRelease)
}

func decodeWorkerFrame(data []byte, dst any) error {
	if len(data) == 0 || len(data) > MaxWorkerFrameBytes {
		return ErrProtocol
	}
	check := json.NewDecoder(bytes.NewReader(data))
	if scanJSON(check, 0) != nil {
		return ErrProtocol
	}
	if _, err := check.Token(); err != io.EOF {
		return ErrProtocol
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil {
		return ErrProtocol
	}
	switch dst.(type) {
	case *WorkerRequest:
		if !exactFields(fields, []string{"request", "lease", "grant"}) {
			return ErrProtocol
		}
		var request map[string]json.RawMessage
		if json.Unmarshal(fields["request"], &request) != nil || !exactFields(request, []string{"version", "operation", "scope", "nonce", "issued_at", "mac"}) {
			return ErrProtocol
		}
	case *WorkerResponse:
		expected := []string{"version", "state", "operation", "nonce", "request_digest", "mac"}
		if _, ok := fields["access_report"]; ok {
			expected = append(expected, "access_report")
		}
		if !exactFields(fields, expected) {
			return ErrProtocol
		}
	default:
		return ErrProtocol
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if dec.Decode(dst) != nil {
		return ErrProtocol
	}
	return nil
}
