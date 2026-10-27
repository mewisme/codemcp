//go:build linux

package worker

import (
	"context"
	"path/filepath"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

type LinuxHelperOSAuthority struct {
	config Config
	path   string
}

func NewLinuxHelperWorkerService(cfg Config, grantKey []byte, grantNonceDir, helperPath string) (*Service, error) {
	if len(grantKey) != 32 || cfg.LeaseDir == "" || !canonicalPath(grantNonceDir) || grantNonceDir == "/" ||
		!canonicalPath(helperPath) || len(helperPath) > 100 {
		return nil, ErrUnprovisioned
	}
	if pathsOverlap(grantNonceDir, filepath.Dir(helperPath)) {
		return nil, ErrUnsafePath
	}
	forbidden := append([]string{cfg.StagingParent, cfg.LeaseDir}, cfg.OperatorConfigRoots...)
	for _, root := range forbidden {
		if canonicalPath(root) && pathsOverlap(grantNonceDir, root) {
			return nil, ErrUnsafePath
		}
		if canonicalPath(root) && pathsOverlap(helperPath, root) {
			return nil, ErrUnsafePath
		}
	}
	key := append([]byte(nil), grantKey...)
	defer clear(key)
	nonces, err := credentialbroker.NewDurableOperationNonceStore(grantNonceDir, int(cfg.BrokerUID))
	if err != nil {
		return nil, ErrUnprovisioned
	}
	grants, err := NewHMACGrantAuthority(key, cfg.BrokerUID, cfg.ControllerUID, nonces)
	if err != nil {
		return nil, err
	}
	authority, err := NewLinuxHelperOSAuthority(cfg, helperPath)
	if err != nil {
		return nil, err
	}
	return NewService(cfg, grants, authority)
}

func NewLinuxHelperOSAuthority(cfg Config, path string) (*LinuxHelperOSAuthority, error) {
	if err := validateConfigPaths(cfg); err != nil {
		return nil, err
	}
	if !canonicalPath(path) || len(path) > 100 || cfg.BrokerGID == 0 {
		return nil, ErrUnsafePath
	}
	copyCfg := cfg
	copyCfg.OperatorConfigRoots = append([]string(nil), cfg.OperatorConfigRoots...)
	return &LinuxHelperOSAuthority{config: copyCfg, path: path}, nil
}

func (a *LinuxHelperOSAuthority) call(ctx context.Context, lease RootLease, operation Operation) (HelperProbeResponse, error) {
	if a == nil || ctx == nil || ctx.Err() != nil || lease.File.Device == 0 || lease.File.Inode == 0 {
		return HelperProbeResponse{}, ErrGrant
	}
	if err := validateRequest(a.config, lease.Request); err != nil {
		return HelperProbeResponse{}, err
	}
	scope := GrantScope{
		Operation: operation, BrokerUID: a.config.BrokerUID, ControllerUID: a.config.ControllerUID,
		WorkspaceID: lease.Request.WorkspaceID, AttemptID: lease.Request.AttemptID,
		WorkspaceRoot: lease.Request.WorkspaceRoot, Root: lease.Request.Root,
		WorkerUID: lease.Request.WorkerUID, WorkerGID: lease.Request.WorkerGID,
	}
	grant, err := WorkerGrantForScope(ctx, scope)
	if err != nil {
		return HelperProbeResponse{}, err
	}
	return CallLinuxHelper(ctx, a.path, a.config.BrokerGID, HelperProbeRequest{
		Version: helperWireVersion,
		Lease:   lease,
		Grant:   grant,
	})
}

func (a *LinuxHelperOSAuthority) ProvisionRoot(ctx context.Context, lease RootLease) error {
	_, err := a.call(ctx, lease, OperationProvision)
	return err
}

func (a *LinuxHelperOSAuthority) InspectWorkerAccess(ctx context.Context, lease RootLease, operatorRoots []string) (AccessReport, error) {
	if a == nil || !sameStrings(a.config.OperatorConfigRoots, operatorRoots) {
		return AccessReport{}, ErrAccess
	}
	result, err := a.call(ctx, lease, OperationVerify)
	if err != nil {
		return AccessReport{}, err
	}
	if result.AccessReport == nil {
		return AccessReport{}, ErrAccess
	}
	return *result.AccessReport, nil
}

func (a *LinuxHelperOSAuthority) ReleaseRoot(ctx context.Context, lease RootLease) error {
	_, err := a.call(ctx, lease, OperationRelease)
	return err
}

func sameStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

var _ OSAuthority = (*LinuxHelperOSAuthority)(nil)
