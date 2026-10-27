//go:build linux

package main

import (
	"reflect"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

func TestServicePolicyUsesCanonicalWorkerRuntimeOptions(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	policy := worker.LinuxBrokerPolicy{Version: 1, Socket: "/run/codemcp/ipc/broker.sock",
		BrokerUID: 31001, ControllerUID: 31002, SocketGID: 31004,
		Worker: &worker.LinuxBrokerWorkerPolicy{
			Config: worker.Config{BrokerUID: 31001, BrokerGID: 31001, ControllerUID: 31002, ControllerGID: 31002,
				StagingParent: "/var/lib/codemcp/staging", LeaseDir: "/var/lib/codemcp/leases",
				OperatorConfigRoots: []string{"/home/operator/.cm"}},
			GrantKeyFile: "/var/lib/codemcp/grant-keys/worker.key", NonceDir: "/var/lib/codemcp/worker-nonces",
			HelperSocket: "/run/codemcp/worker-helper/resource.sock", SupervisorID: strings.Repeat("a", 64),
		}}
	opts, err := serviceOptionsFromPolicy(policy)
	if err != nil || opts.BrokerGID != 31001 || opts.ControllerGID != 31002 ||
		opts.GrantKeyPath != policy.Worker.GrantKeyFile || opts.GrantNonceDir != policy.Worker.NonceDir ||
		opts.SupervisorID != policy.Worker.SupervisorID || opts.HelperPath != policy.Worker.HelperSocket ||
		opts.StagingParent != policy.Worker.Config.StagingParent || opts.LeaseDir != policy.Worker.Config.LeaseDir ||
		!reflect.DeepEqual(opts.OperatorConfigRoots, policy.Worker.Config.OperatorConfigRoots) {
		t.Fatalf("canonical worker options lost: %+v %v", opts, err)
	}
	opts.OperatorConfigRoots[0] = "/changed"
	if policy.Worker.Config.OperatorConfigRoots[0] != "/home/operator/.cm" {
		t.Fatal("runtime options alias the policy")
	}
}
