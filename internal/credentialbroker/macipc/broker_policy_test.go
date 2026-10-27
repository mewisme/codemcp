package macipc

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func brokerPolicyFixture() BrokerPolicy {
	return BrokerPolicy{Version: 1, SocketPath: "/private/run/codemcp/broker-ipc/broker.sock",
		BrokerUID: 420, BrokerGID: 420, ControllerUID: 501, ControllerGID: 20, WorkerUID: 421, SocketGID: 422,
		AuthKeyPath: "/private/var/db/codemcp-broker-keys/inspection.key", NonceDir: "/private/var/db/codemcp-broker-nonces",
		BrokerImageSHA256: strings.Repeat("a", 64), HelperPolicySHA256: strings.Repeat("b", 64),
		Scope: credentialbroker.OperationScope{Domain: "workspace", Account: "operator", Name: "inspect"}}
}

func TestBrokerPolicyPinsIndependentIdentitiesAndHelper(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	p := brokerPolicyFixture()
	body, _ := json.Marshal(p)
	got, err := DecodeBrokerPolicy(body)
	if err != nil || got != p || got.Endpoint().BrokerUID != 420 {
		t.Fatalf("valid broker policy refused: %+v %v", got, err)
	}
	helper := policyFixture()
	helper.ControllerUID = p.BrokerUID
	helper.WorkerUID = p.WorkerUID
	helper.Scope.WorkerUID = p.WorkerUID
	helper.SocketGID = p.BrokerGID
	if !BrokerPolicyMatchesHelper(p, helper) {
		t.Fatal("matching independent helper refused")
	}
	helper.ControllerUID = p.ControllerUID
	if BrokerPolicyMatchesHelper(p, helper) {
		t.Fatal("operator substituted for broker/helper principal")
	}
	helper.ControllerUID = p.BrokerUID
	helper.Scope.WorkspaceRoot = "/private/var/db"
	if BrokerPolicyMatchesHelper(p, helper) {
		t.Fatal("helper workspace overlapped private broker state")
	}
}

func TestBrokerPolicyRejectsUnsafeScopeAndAmbiguousJSON(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for name, edit := range map[string]func(*BrokerPolicy){
		"same user":       func(p *BrokerPolicy) { p.ControllerUID = p.BrokerUID },
		"shared group":    func(p *BrokerPolicy) { p.SocketGID = p.BrokerGID },
		"root":            func(p *BrokerPolicy) { p.BrokerUID = 0 },
		"unknown version": func(p *BrokerPolicy) { p.Version++ },
		"shared state":    func(p *BrokerPolicy) { p.AuthKeyPath = p.NonceDir + "/key" },
		"unbound helper":  func(p *BrokerPolicy) { p.HelperPolicySHA256 = "" },
		"foreign socket":  func(p *BrokerPolicy) { p.SocketPath = "/tmp/socket" },
	} {
		t.Run(name, func(t *testing.T) {
			p := brokerPolicyFixture()
			edit(&p)
			body, _ := json.Marshal(p)
			if _, err := DecodeBrokerPolicy(body); !errors.Is(err, ErrPolicy) {
				t.Fatal("unsafe policy accepted")
			}
		})
	}
	body, _ := json.Marshal(brokerPolicyFixture())
	for _, raw := range []string{
		string(body) + "{}", "null", "[]",
		strings.Replace(string(body), `"version":1`, `"version":1,"Version":1`, 1),
		strings.Replace(string(body), `"version":1`, `"version":1,"secret":"raw"`, 1),
		strings.Replace(string(body), `"domain":"workspace"`, `"domain":"workspace","Domain":"workspace"`, 1),
	} {
		if _, err := DecodeBrokerPolicy([]byte(raw)); !errors.Is(err, ErrPolicy) {
			t.Fatalf("ambiguous policy accepted: %q", raw)
		}
	}
}
