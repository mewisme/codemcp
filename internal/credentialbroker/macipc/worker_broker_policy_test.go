//go:build linux || darwin

package macipc

import (
	"encoding/json"
	"testing"
)

func TestBrokerWorkerPolicyMatchesHelperIdentitiesAndPrivateStores(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	p := brokerPolicyFixture()
	p.Worker = &BrokerWorkerPolicy{GrantKeyPath: "/private/var/db/codemcp-broker-worker-key/worker.key", NonceDir: "/private/var/db/codemcp-broker-worker-nonces"}
	helper := workerPolicyFixture()
	helper.ControllerUID = p.BrokerUID
	helper.SocketGID = p.BrokerGID
	helper.WorkerUID = p.WorkerUID
	helper.Scope.WorkerUID = p.WorkerUID
	helper.Worker.Config.BrokerUID = p.BrokerUID
	helper.Worker.Config.BrokerGID = p.BrokerGID
	helper.Worker.Config.ControllerUID = p.ControllerUID
	helper.Worker.Config.ControllerGID = p.ControllerGID
	helper.Worker.WorkerGID = 421
	if !BrokerPolicyMatchesHelper(p, helper) {
		t.Fatal("matching independently pinned worker policies refused")
	}
	body, _ := json.Marshal(p)
	decoded, err := DecodeBrokerPolicy(body)
	if err != nil || decoded.Worker == nil || *decoded.Worker != *p.Worker {
		t.Fatalf("worker policy changed: %v", err)
	}
	for _, change := range []func(*BrokerPolicy, *Config){
		func(p *BrokerPolicy, _ *Config) { p.Worker = nil },
		func(_ *BrokerPolicy, h *Config) { h.Worker = nil },
		func(_ *BrokerPolicy, h *Config) { h.Worker.Config.ControllerUID++ },
		func(p *BrokerPolicy, h *Config) { h.Worker.WorkerGID = p.SocketGID },
		func(p *BrokerPolicy, h *Config) { p.Worker.GrantKeyPath = h.Worker.GrantKeyPath },
		func(p *BrokerPolicy, h *Config) { p.Worker.NonceDir = h.Worker.GrantNonceDir },
		func(p *BrokerPolicy, h *Config) { p.Worker.GrantKeyPath = h.Worker.WorkspaceRoots[0] + "/key" },
	} {
		bad := p
		w := *p.Worker
		bad.Worker = &w
		h := cloneConfig(helper)
		change(&bad, &h)
		if BrokerPolicyMatchesHelper(bad, h) {
			t.Fatal("worker service policy drift accepted")
		}
	}
}
