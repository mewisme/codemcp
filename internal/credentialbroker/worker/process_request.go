package worker

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

func NewSignedLaunchGrant(cfg Config, req LaunchRequest, key []byte) (SignedWorkerGrant, error) {
	scope, err := LaunchGrantScope(cfg, req)
	if err != nil {
		return SignedWorkerGrant{}, err
	}
	grant, err := NewSignedWorkerGrant(scope, key)
	if err != nil {
		return SignedWorkerGrant{}, err
	}
	grant.Nonce = req.ExecutionID
	grant.MAC = hex.EncodeToString(workerGrantMAC(grant, key))
	return grant, nil
}

func launchGrantForRequest(ctx context.Context, scope GrantScope, req LaunchRequest) (SignedWorkerGrant, error) {
	proof, err := WorkerGrantForScope(ctx, scope)
	if err != nil || proof.Nonce != req.ExecutionID {
		return SignedWorkerGrant{}, ErrGrant
	}
	return proof, nil
}

const (
	maxLaunchArguments    = 128
	maxLaunchEnvironment  = 256
	maxLaunchFieldBytes   = 4096
	maxLaunchPayloadBytes = 65536
)

type LaunchRequest struct {
	Lease        RootLease `json:"lease"`
	SupervisorID string    `json:"supervisor_id"`
	ExecutionID  string    `json:"execution_id"`
	Executable   string    `json:"executable"`
	Arguments    []string  `json:"arguments"`
	Environment  []string  `json:"environment"`
	Directory    string    `json:"directory"`
}

func validateLaunchRequest(req LaunchRequest) error {
	if len(req.SupervisorID) != 64 || strings.Trim(req.SupervisorID, "0123456789abcdef") != "" {
		return ErrGrant
	}
	if len(req.ExecutionID) != 32 || strings.Trim(req.ExecutionID, "0123456789abcdef") != "" {
		return ErrGrant
	}
	for _, field := range []string{req.Executable, req.Directory, req.Lease.Request.WorkspaceID, req.Lease.Request.AttemptID,
		req.Lease.Request.WorkspaceRoot, req.Lease.Request.Root} {
		if !utf8.ValidString(field) {
			return ErrGrant
		}
	}
	if !canonicalPath(req.Executable) || filepath.Dir(req.Executable) == req.Executable || len(req.Executable) > maxLaunchFieldBytes ||
		!canonicalPath(req.Directory) || len(req.Directory) > maxLaunchFieldBytes {
		return ErrUnsafePath
	}
	rel, err := filepath.Rel(req.Lease.Request.WorkspaceRoot, req.Directory)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return ErrUnsafePath
	}
	if req.Lease.File.Device == 0 || req.Lease.File.Inode == 0 {
		return ErrLease
	}
	if len(req.Arguments) == 0 || len(req.Arguments) > maxLaunchArguments || (len(req.Arguments) > 0 && req.Arguments[0] == "") ||
		req.Environment == nil || len(req.Environment) > maxLaunchEnvironment {
		return ErrGrant
	}
	total := len(req.Executable) + len(req.Directory)
	for _, arg := range req.Arguments {
		if !utf8.ValidString(arg) || len(arg) > maxLaunchFieldBytes || strings.IndexByte(arg, 0) >= 0 {
			return ErrGrant
		}
		total += len(arg)
	}
	seen := make(map[string]bool, len(req.Environment))
	for _, entry := range req.Environment {
		name, _, ok := strings.Cut(entry, "=")
		if !ok || !utf8.ValidString(entry) || len(entry) > maxLaunchFieldBytes || len(name) == 0 || seen[name] || !validLaunchEnvName(name) || strings.IndexByte(entry, 0) >= 0 {
			return ErrGrant
		}
		seen[name] = true
		total += len(entry)
	}
	if total > maxLaunchPayloadBytes {
		return ErrGrant
	}
	return nil
}

func validLaunchEnvName(name string) bool {
	for i := 0; i < len(name); i++ {
		c := name[i]
		if c == '_' || c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || i > 0 && c >= '0' && c <= '9' {
			continue
		}
		return false
	}
	return true
}

func LaunchRequestDigest(req LaunchRequest) (string, error) {
	if err := validateLaunchRequest(req); err != nil {
		return "", err
	}
	data, err := json.Marshal(req)
	if err != nil {
		return "", errors.Join(ErrGrant, err)
	}
	if len(data) > maxLaunchPayloadBytes {
		return "", ErrGrant
	}
	hash := sha256.New()
	_, _ = hash.Write([]byte("codemcp/worker-launch/v1\x00"))
	_, _ = hash.Write(data)
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func LaunchGrantScope(cfg Config, req LaunchRequest) (GrantScope, error) {
	if err := validateRequest(cfg, req.Lease.Request); err != nil {
		return GrantScope{}, err
	}
	digest, err := LaunchRequestDigest(req)
	if err != nil {
		return GrantScope{}, err
	}
	r := req.Lease.Request
	scope := GrantScope{
		Operation: OperationLaunch, CommandDigest: digest,
		BrokerUID: cfg.BrokerUID, ControllerUID: cfg.ControllerUID,
		WorkspaceID: r.WorkspaceID, AttemptID: r.AttemptID, WorkspaceRoot: r.WorkspaceRoot,
		Root: r.Root, WorkerUID: r.WorkerUID, WorkerGID: r.WorkerGID,
	}
	if !validSignedGrantScope(scope) {
		return GrantScope{}, ErrGrant
	}
	return scope, nil
}
