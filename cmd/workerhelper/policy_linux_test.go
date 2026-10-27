//go:build linux

package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

func validSyntheticPolicy() helperPolicy {
	return helperPolicy{
		Version: helperPolicyVersion,
		Config: worker.Config{
			BrokerUID: 2001, BrokerGID: 2001, ControllerUID: 2002, ControllerGID: 2002,
			StagingParent: "/var/lib/codemcp/staging", LeaseDir: "/var/lib/codemcp/leases",
			OperatorConfigRoots: []string{"/home/operator/.cm"},
		},
		Socket: "/run/codemcp/worker-helper/verify.sock", KeyFile: "/etc/codemcp/worker-helper-key/key",
		NonceDir: "/var/lib/codemcp/worker-helper-replay",
	}
}

func TestOperatorHelperPolicyRejectsAmbiguousAndUnsafeInput(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	good, err := json.Marshal(validSyntheticPolicy())
	if err != nil {
		t.Fatal(err)
	}
	if got, err := decodeHelperPolicy(good); err != nil || got.Config.BrokerUID != 2001 {
		t.Fatalf("valid synthetic review rejected: %v", err)
	}
	for _, raw := range []string{
		"{}{}", "null", "[]", "{\"version\":1,\"version\":1}",
		"{\"version\":1,\"VERSION\":1}",
		"{\"version\":1,\"unknown\":true}",
		`{"version":1,"worker":{"BrokerUID":2001,"brokeruid":2002}}`,
		string(good) + " true", strings.Repeat("x", helperPolicyMaxBytes+1),
	} {
		if _, err := decodeHelperPolicy([]byte(raw)); !errors.Is(err, errHelperPolicy) {
			t.Fatalf("unsafe policy accepted: %.90q: %v", raw, err)
		}
	}
	for _, mutate := range []func(*helperPolicy){
		func(p *helperPolicy) { p.Config.BrokerUID = p.Config.ControllerUID },
		func(p *helperPolicy) { p.Config.BrokerGID = p.Config.ControllerGID },
		func(p *helperPolicy) { p.NonceDir = p.Config.LeaseDir },
		func(p *helperPolicy) { p.Socket = "/var/lib/codemcp/staging/a.sock" },
		func(p *helperPolicy) { p.KeyFile = p.NonceDir + "/key" },
		func(p *helperPolicy) { p.Config.OperatorConfigRoots = []string{p.KeyFile} },
		func(p *helperPolicy) { p.Config.OperatorConfigRoots = nil },
		func(p *helperPolicy) { p.Config.LeaseDir = "relative-dir" },
		func(p *helperPolicy) { p.Socket = "/" },
		func(p *helperPolicy) { p.Socket = "/run/codemcp/other/verify.sock" },
		func(p *helperPolicy) { p.KeyFile = "/etc/codemcp/worker-helper/public-key" },
		func(p *helperPolicy) { p.NonceDir = "/var/lib/codemcp/unapproved-replay" },
		func(p *helperPolicy) { p.Version++ },
	} {
		p := validSyntheticPolicy()
		mutate(&p)
		data, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := decodeHelperPolicy(data); !errors.Is(err, errHelperPolicy) {
			t.Fatalf("unsafe policy accepted: %+v", p)
		}
	}
}

func TestWorkerHelperCLIRequiresExplicitIsolatedOperation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, args := range [][]string{
		nil, {"--policy", "/etc/codemcp/helper/policy"}, {"--inspect"}, {"--serve"},
		{"--policy", "/etc/codemcp/helper/policy", "--inspect", "--serve"},
		{"--policy", "/etc/codemcp/helper/policy", "--inspect", "extra"},
	} {
		if err := run(context.Background(), args); err == nil {
			t.Fatalf("unsafe CLI combination accepted: %v", args)
		}
	}
	if os.Geteuid() != 0 {
		if _, err := readRootFile("/etc/codemcp/helper/policy", helperPolicyMaxBytes, false); !errors.Is(err, errHelperPolicy) {
			t.Fatalf("non-root read accepted: %v", err)
		}
	}
	if trustedRootFilesystem(0x01021997) || trustedRootFilesystem(0x65735546) {
		t.Fatal("untrusted helper policy filesystem accepted")
	}
}

func TestWorkerHelperProcessSupervisorPolicyFailsClosed(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	good := validSyntheticPolicy()
	good.Process = &worker.LinuxProcessSupervisorConfig{
		WorkspaceRoots: []string{"/srv/codemcp/workspace"},
		StateDirectory: "/var/lib/codemcp/worker-process-records",
		CgroupRoot:     "/sys/fs/cgroup/codemcp-worker",
		MaxProcesses:   32, MaxMemoryBytes: 256 << 20,
	}
	data, err := json.Marshal(good)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := decodeHelperPolicy(data); err != nil || got.Process == nil || !got.Process.Equal(*good.Process) {
		t.Fatalf("explicit supervisor policy rejected: %+v %v", got.Process, err)
	}
	for name, mutate := range map[string]func(*worker.LinuxProcessSupervisorConfig){
		"missing state directory":  func(c *worker.LinuxProcessSupervisorConfig) { c.StateDirectory = "" },
		"relative state directory": func(c *worker.LinuxProcessSupervisorConfig) { c.StateDirectory = "state" },
		"state in private key":     func(c *worker.LinuxProcessSupervisorConfig) { c.StateDirectory = good.KeyFile },
		"state in replay journal":  func(c *worker.LinuxProcessSupervisorConfig) { c.StateDirectory = good.NonceDir + "/records" },
		"state in operator root":   func(c *worker.LinuxProcessSupervisorConfig) { c.StateDirectory = good.Config.OperatorConfigRoots[0] },
		"state in cgroup":          func(c *worker.LinuxProcessSupervisorConfig) { c.StateDirectory = c.CgroupRoot + "/records" },
		"untrusted cgroup":         func(c *worker.LinuxProcessSupervisorConfig) { c.CgroupRoot = "/tmp/cgroup" },
		"cgroup traversal":         func(c *worker.LinuxProcessSupervisorConfig) { c.CgroupRoot = "/sys/fs/cgroup/../tmp" },
		"missing cgroup":           func(c *worker.LinuxProcessSupervisorConfig) { c.CgroupRoot = "/sys/fs/cgroup/" },
		"zero processes":           func(c *worker.LinuxProcessSupervisorConfig) { c.MaxProcesses = 0 },
		"unbounded processes":      func(c *worker.LinuxProcessSupervisorConfig) { c.MaxProcesses = 4097 },
		"insufficient memory":      func(c *worker.LinuxProcessSupervisorConfig) { c.MaxMemoryBytes = 63 << 20 },
		"unbounded memory":         func(c *worker.LinuxProcessSupervisorConfig) { c.MaxMemoryBytes = 1<<40 + 1 },
		"missing workspaces":       func(c *worker.LinuxProcessSupervisorConfig) { c.WorkspaceRoots = nil },
		"workspace in operator root": func(c *worker.LinuxProcessSupervisorConfig) {
			c.WorkspaceRoots = []string{good.Config.OperatorConfigRoots[0]}
		},
		"workspace in replay": func(c *worker.LinuxProcessSupervisorConfig) { c.WorkspaceRoots = []string{good.NonceDir} },
		"workspace in policy parent": func(c *worker.LinuxProcessSupervisorConfig) {
			c.WorkspaceRoots = []string{"/etc/codemcp/worker-helper"}
		},
		"workspace at policy file": func(c *worker.LinuxProcessSupervisorConfig) {
			c.WorkspaceRoots = []string{worker.LinuxHelperPolicyPath}
		},
	} {
		t.Run(name, func(t *testing.T) {
			candidate := good
			process := good.Process.Clone()
			mutate(&process)
			candidate.Process = &process
			body, err := json.Marshal(candidate)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := decodeHelperPolicy(body); !errors.Is(err, errHelperPolicy) {
				t.Fatalf("unsafe native process policy admitted: %+v: %v", process, err)
			}
		})
	}
}
