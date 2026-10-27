package macipc

import (
	"path/filepath"
	"strings"

	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

type WorkerPolicy struct {
	Config         worker.Config `json:"config"`
	WorkerGID      uint32        `json:"worker_gid"`
	GrantKeyPath   string        `json:"grant_key_path"`
	GrantNonceDir  string        `json:"grant_nonce_dir"`
	WorkspaceRoots []string      `json:"workspace_roots"`
}

func validWorkerPolicy(cfg Config) bool {
	p := cfg.Worker
	if p == nil {
		return true
	}
	if p.Config.BrokerUID != cfg.ControllerUID || p.Config.BrokerGID != cfg.SocketGID ||
		p.Config.ControllerUID == cfg.ControllerUID || p.Config.ControllerUID == cfg.WorkerUID ||
		p.Config.ControllerUID == 0 || p.Config.ControllerGID == 0 || p.Config.LeaseDir == "" ||
		p.WorkerGID == 0 || p.WorkerGID == p.Config.BrokerGID || p.WorkerGID == p.Config.ControllerGID ||
		p.Config.ControllerGID == p.Config.BrokerGID || len(p.Config.OperatorConfigRoots) > 32 ||
		len(p.WorkspaceRoots) == 0 || len(p.WorkspaceRoots) > 32 ||
		!canonical(p.GrantKeyPath) || !canonical(p.GrantNonceDir) ||
		!strings.HasPrefix(p.GrantKeyPath, "/private/var/db/") || !strings.HasPrefix(p.GrantNonceDir, "/private/var/db/") {
		return false
	}
	protected := []string{cfg.SocketPath, cfg.HelperPath, cfg.PlistPath, cfg.ControllerKeyPath, cfg.HelperKeyPath,
		cfg.ReplayDir, InstalledPolicyPath, BrokerPolicyPath, p.GrantKeyPath, p.GrantNonceDir, p.Config.LeaseDir, p.Config.StagingParent}
	for i, path := range protected {
		for _, other := range protected[i+1:] {
			if overlapsPath(path, other) {
				return false
			}
		}
	}
	seen := map[string]bool{}
	for _, root := range p.WorkspaceRoots {
		if !canonical(root) || seen[root] {
			return false
		}
		seen[root] = true
		req := worker.Request{WorkspaceID: "policy", AttemptID: "policy", WorkspaceRoot: root,
			Root: filepath.Join(p.Config.StagingParent, "policy-validation"), WorkerUID: cfg.WorkerUID, WorkerGID: p.WorkerGID}
		if worker.ValidateResourceRequest(p.Config, req) != nil {
			return false
		}
		for _, path := range protected {
			if overlapsPath(root, path) {
				return false
			}
		}
	}
	for _, root := range p.Config.OperatorConfigRoots {
		for _, path := range protected {
			if overlapsPath(root, path) {
				return false
			}
		}
	}
	return true
}

func workerScope(cfg Config, lease worker.RootLease, operation worker.Operation) (worker.GrantScope, error) {
	if cfg.Worker == nil || !validConfig(cfg) || lease.Request.WorkerUID != cfg.WorkerUID || lease.Request.WorkerGID != cfg.Worker.WorkerGID {
		return worker.GrantScope{}, ErrPolicy
	}
	allowed := false
	for _, root := range cfg.Worker.WorkspaceRoots {
		if root == lease.Request.WorkspaceRoot {
			allowed = true
		}
	}
	if !allowed {
		return worker.GrantScope{}, ErrAuth
	}
	return worker.ResourceGrantScope(cfg.Worker.Config, lease, operation)
}

func cloneConfig(cfg Config) Config {
	if cfg.Worker != nil {
		p := *cfg.Worker
		p.Config.OperatorConfigRoots = append([]string(nil), p.Config.OperatorConfigRoots...)
		p.WorkspaceRoots = append([]string(nil), p.WorkspaceRoots...)
		cfg.Worker = &p
	}
	return cfg
}
