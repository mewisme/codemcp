//go:build linux

package provision

import (
	"crypto/sha256"
	"encoding/hex"
	"path/filepath"
	"slices"
	"strings"

	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

func inspectBrokerRuntimePolicy(req OperatorPreviewRequest, probe linuxProvisionProbe) (worker.LinuxBrokerPolicy, error) {
	var policy worker.LinuxBrokerPolicy
	digest := req.BrokerService.ConfigSHA256
	if len(digest) != 64 || strings.Trim(digest, "0123456789abcdef") != "" ||
		linuxOwnedPath(worker.LinuxBrokerPolicyPath, probe.lstat, false) != nil {
		return policy, ErrUnsafePath
	}
	info, err := probe.lstat(worker.LinuxBrokerPolicyPath)
	if err != nil || info.Mode().Perm() != 0644 {
		return policy, ErrUnsafePath
	}
	data, err := probe.readFile(worker.LinuxBrokerPolicyPath, worker.LinuxBrokerPolicyMaxBytes)
	if err != nil || len(data) > worker.LinuxBrokerPolicyMaxBytes {
		return policy, ErrUnsafePath
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != digest {
		return policy, ErrUnsafePath
	}
	policy, err = worker.DecodeLinuxBrokerPolicy(data)
	if err != nil || !brokerRuntimeMatchesProposal(policy, req) {
		return worker.LinuxBrokerPolicy{}, ErrUnsafePath
	}
	return policy, nil
}

func brokerRuntimeMatchesProposal(policy worker.LinuxBrokerPolicy, req OperatorPreviewRequest) bool {
	if req.SocketAccess == nil || policy.Socket != req.SocketAccess.Path ||
		uint64(policy.BrokerUID) != uint64(req.Principals.Broker.UID) ||
		uint64(policy.ControllerUID) != uint64(req.Principals.Controller.UID) ||
		uint64(policy.SocketGID) != uint64(req.SocketAccess.GID) {
		return false
	}
	if req.WorkerHelper == nil {
		return policy.Worker == nil
	}
	w := policy.Worker
	h := req.WorkerHelper
	if w == nil || uint64(w.Config.BrokerGID) != uint64(req.Principals.Broker.GID) ||
		uint64(w.Config.ControllerGID) != uint64(req.Principals.Controller.GID) ||
		w.Config.StagingParent != h.StagingParent || w.Config.LeaseDir != h.LeaseDirectory ||
		w.HelperSocket != h.SocketPath || !slices.Equal(w.Config.OperatorConfigRoots, req.OperatorConfigRoots) ||
		!safeSystemdPath(w.NonceDir) {
		return false
	}
	expectedSupervisor := ""
	if h.Process != nil {
		expectedSupervisor = worker.LinuxProcessSupervisorID(w.Config, *h.Process)
		for _, root := range h.Process.WorkspaceRoots {
			if pathsOverlap(root, w.NonceDir) || pathsOverlap(root, w.GrantKeyFile) {
				return false
			}
		}
	}
	if w.SupervisorID != expectedSupervisor {
		return false
	}
	for _, protected := range []string{req.Runtime.Broker, req.Runtime.Controller, req.Runtime.Worker,
		req.Storage.StorageRoot, h.ReplayDirectory, filepath.Dir(worker.LinuxHelperPolicyPath)} {
		if pathsOverlap(w.NonceDir, protected) || pathsOverlap(w.GrantKeyFile, protected) {
			return false
		}
	}
	return true
}
