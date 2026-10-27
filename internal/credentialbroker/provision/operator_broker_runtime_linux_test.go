//go:build linux

package provision

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

func workerBrokerRuntimeFixture() (OperatorPreviewRequest, worker.LinuxBrokerPolicy) {
	req := socketAccessFixture()
	h := helperTestPolicy()
	h.Process = &worker.LinuxProcessSupervisorConfig{StateDirectory: "/var/lib/codemcp/process-records",
		CgroupRoot: "/sys/fs/cgroup/codemcp-worker", MaxProcesses: 32, MaxMemoryBytes: 256 << 20,
		WorkspaceRoots: []string{"/srv/project"}}
	req.WorkerHelper = &h
	policy := fixtureBrokerRuntime(req)
	policy.Worker = &worker.LinuxBrokerWorkerPolicy{
		Config: worker.Config{BrokerUID: policy.BrokerUID, BrokerGID: uint32(req.Principals.Broker.GID),
			ControllerUID: policy.ControllerUID, ControllerGID: uint32(req.Principals.Controller.GID),
			StagingParent: h.StagingParent, LeaseDir: h.LeaseDirectory, OperatorConfigRoots: req.OperatorConfigRoots},
		GrantKeyFile: "/var/lib/codemcp/broker-grant-keys/worker.key", NonceDir: "/var/lib/codemcp/broker-worker-nonces",
		HelperSocket: h.SocketPath,
	}
	policy.Worker.SupervisorID = worker.LinuxProcessSupervisorID(policy.Worker.Config, *h.Process)
	return req, policy
}

func runtimePolicyProbe(req OperatorPreviewRequest, policy worker.LinuxBrokerPolicy, binary []byte) (OperatorPreviewRequest, linuxProvisionProbe) {
	fixtureBrokerPolicy(&req, binary)
	data, _ := json.Marshal(policy)
	sum := sha256.Sum256(data)
	req.BrokerService.ConfigSHA256 = hex.EncodeToString(sum[:])
	unit := fixtureServiceContents(req)
	basePaths := linuxUnitRequirements(req)["ReadWritePaths"]
	paths := linuxUnitRequirementsWithPolicy(req, &policy)["ReadWritePaths"]
	unit = []byte(strings.Replace(string(unit), "ReadWritePaths="+basePaths, "ReadWritePaths="+paths, 1))
	probe := fixtureBrokerUnitProbe(req, unit, binary)
	read := probe.readFile
	probe.readFile = func(path string, limit int64) ([]byte, error) {
		if path == worker.LinuxBrokerPolicyPath {
			return append([]byte(nil), data...), nil
		}
		return read(path, limit)
	}
	return req, probe
}

func TestBrokerRuntimeReviewBindsRootedPolicyToProposal(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for name, mutate := range map[string]func(*worker.LinuxBrokerPolicy){
		"accepted":           func(*worker.LinuxBrokerPolicy) {},
		"socket":             func(p *worker.LinuxBrokerPolicy) { p.Socket += ".other" },
		"controller":         func(p *worker.LinuxBrokerPolicy) { p.ControllerUID++; p.Worker.Config.ControllerUID++ },
		"helper":             func(p *worker.LinuxBrokerPolicy) { p.Worker.HelperSocket += ".other" },
		"staging":            func(p *worker.LinuxBrokerPolicy) { p.Worker.Config.StagingParent += "-other" },
		"operator roots":     func(p *worker.LinuxBrokerPolicy) { p.Worker.Config.OperatorConfigRoots = []string{"/home/other/.cm"} },
		"supervisor":         func(p *worker.LinuxBrokerPolicy) { p.Worker.SupervisorID = strings.Repeat("b", 64) },
		"nonce in workspace": func(p *worker.LinuxBrokerPolicy) { p.Worker.NonceDir = "/srv/project/nonces" },
		"key in workspace":   func(p *worker.LinuxBrokerPolicy) { p.Worker.GrantKeyFile = "/srv/project/key" },
	} {
		t.Run(name, func(t *testing.T) {
			req, policy := workerBrokerRuntimeFixture()
			mutate(&policy)
			req, probe := runtimePolicyProbe(req, policy, []byte("synthetic executable"))
			unit, err := inspectLinuxBrokerUnitSources(req, probe)
			if name != "accepted" {
				if !errors.Is(err, ErrUnsafePath) {
					t.Fatalf("repinned scope drift accepted: %+v %v", unit, err)
				}
				return
			}
			if err != nil || !unit.ConfigVerified || !unit.ContentVerified || unit.EffectiveVerified ||
				unit.RequiredDirectives["ExecStart"] != fixtureBrokerBinary+" --service-policy="+worker.LinuxBrokerPolicyPath ||
				!strings.Contains(unit.RequiredDirectives["ReadWritePaths"], policy.Worker.NonceDir+" "+policy.Worker.Config.LeaseDir) {
				t.Fatalf("runtime contract missing: %+v %v", unit, err)
			}
		})
	}
}

func TestBrokerRuntimeReviewRejectsMissingChangedAndUntrustedPolicy(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, attack := range []string{"missing", "changed", "writable", "symlink", "unbound"} {
		t.Run(attack, func(t *testing.T) {
			req, policy := workerBrokerRuntimeFixture()
			req, probe := runtimePolicyProbe(req, policy, []byte("synthetic executable"))
			read, stat := probe.readFile, probe.lstat
			switch attack {
			case "missing", "writable", "symlink":
				probe.lstat = func(path string) (os.FileInfo, error) {
					if path == worker.LinuxBrokerPolicyPath {
						switch attack {
						case "missing":
							return nil, os.ErrNotExist
						case "writable":
							return provisioningFileInfo{mode: 0666, link: 1}, nil
						case "symlink":
							return provisioningFileInfo{mode: os.ModeSymlink | 0644, link: 1}, nil
						}
					}
					return stat(path)
				}
			case "changed":
				probe.readFile = func(path string, limit int64) ([]byte, error) {
					if path == worker.LinuxBrokerPolicyPath {
						return []byte("{}"), nil
					}
					return read(path, limit)
				}
			case "unbound":
				req.BrokerService.ConfigSHA256 = ""
			}
			unit, err := inspectLinuxBrokerUnitSources(req, probe)
			if attack == "unbound" {
				if err != nil || unit.ConfigVerified || unit.ContentVerified || unit.VerificationBlocker != "trusted_operator_runtime_policy_required" {
					t.Fatalf("unbound runtime accepted: %+v %v", unit, err)
				}
			} else if !errors.Is(err, ErrUnsafePath) {
				t.Fatalf("untrusted policy accepted: %+v %v", unit, err)
			}
		})
	}
}
