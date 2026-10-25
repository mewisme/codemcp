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
