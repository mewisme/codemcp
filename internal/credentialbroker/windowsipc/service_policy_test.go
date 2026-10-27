package windowsipc

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func servicePolicyFixture() ServicePolicy {
	return ServicePolicy{Version: 1, ServiceName: BrokerServiceName, PipeName: `\\.\pipe\codemcp-broker`,
		BrokerSID: "S-1-5-80-1-2-3-4-5", ControllerSID: "S-1-5-21-10-20-30-1001", WorkerSID: "S-1-5-80-5-4-3-2-1",
		BrokerImageSHA256: strings.Repeat("a", 64), JournalDir: BrokerJournalPath, KeyFile: BrokerKeyDirectory + "inspection.key",
		Scope: Scope{Domain: "workspace", Account: "operator", Name: "inspect"}}
}

func TestServicePolicyRoundTripKeepsSecretsOutsideConfiguration(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	policy := servicePolicyFixture()
	data, err := json.Marshal(policy)
	if err != nil {
		t.Fatal(err)
	}
	got, err := DecodeServicePolicy(data)
	if err != nil || got != policy {
		t.Fatalf("service configuration changed: %+v %v", got, err)
	}
	cfg := got.Config()
	if len(cfg.Key) != 0 || len(cfg.WorkerGrantKey) != 0 || cfg.ServiceName != policy.ServiceName ||
		cfg.Scope != policy.Scope || cfg.BrokerSID != policy.BrokerSID || cfg.ControllerSID != policy.ControllerSID ||
		cfg.WorkerSID != policy.WorkerSID || cfg.JournalDir != policy.JournalDir || cfg.BrokerImageSHA256 != policy.BrokerImageSHA256 {
		t.Fatal("runtime configuration lost policy binding or introduced a key")
	}
	if ServicePolicyDigest(data) == ServicePolicyDigest(append(append([]byte(nil), data...), '\n')) {
		t.Fatal("policy digest did not bind exact installed bytes")
	}
}

func TestServicePolicyRejectsAmbiguousInputAndPrivilegeDrift(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for name, change := range map[string]func(*ServicePolicy){
		"future version":    func(p *ServicePolicy) { p.Version++ },
		"foreign service":   func(p *ServicePolicy) { p.ServiceName = "OtherService" },
		"shared principal":  func(p *ServicePolicy) { p.ControllerSID = p.BrokerSID },
		"system broker":     func(p *ServicePolicy) { p.BrokerSID = "S-1-5-18" },
		"privileged worker": func(p *ServicePolicy) { p.WorkerSID = "S-1-5-21-10-20-30-500" },
		"ambiguous SID":     func(p *ServicePolicy) { p.WorkerSID = "S-1-5-80-01-2-3-4-5" },
		"foreign journal":   func(p *ServicePolicy) { p.JournalDir = `C:\other\journal` },
		"foreign key":       func(p *ServicePolicy) { p.KeyFile = `C:\other\key` },
		"key traversal":     func(p *ServicePolicy) { p.KeyFile = BrokerKeyDirectory + `..\key` },
		"key stream":        func(p *ServicePolicy) { p.KeyFile = BrokerKeyDirectory + "auth.key:stream" },
		"key alias":         func(p *ServicePolicy) { p.KeyFile = BrokerKeyDirectory + "auth.key." },
		"remote pipe":       func(p *ServicePolicy) { p.PipeName = `\\remote\pipe\broker` },
		"nested pipe":       func(p *ServicePolicy) { p.PipeName = `\\.\pipe\broker\other` },
		"missing scope":     func(p *ServicePolicy) { p.Scope.Account = "" },
		"unbound image":     func(p *ServicePolicy) { p.BrokerImageSHA256 = "" },
	} {
		t.Run(name, func(t *testing.T) {
			p := servicePolicyFixture()
			change(&p)
			data, _ := json.Marshal(p)
			if _, err := DecodeServicePolicy(data); !errors.Is(err, ErrInvalid) {
				t.Fatal("unsafe service policy accepted")
			}
		})
	}
	data, _ := json.Marshal(servicePolicyFixture())
	for _, raw := range []string{
		"null", "[]", string(data) + "{}",
		strings.Replace(string(data), `"version":1`, `"version":1,"version":1`, 1),
		strings.Replace(string(data), `"version":1`, `"version":1,"Version":1`, 1),
		strings.Replace(string(data), `"version":1`, `"version":1,"key":"secret"`, 1),
		strings.Replace(string(data), `"domain":"workspace"`, `"domain":"workspace","Domain":"workspace"`, 1),
		strings.Repeat(" ", ServicePolicyMaxBytes+1),
	} {
		if _, err := DecodeServicePolicy([]byte(raw)); !errors.Is(err, ErrInvalid) {
			t.Fatalf("ambiguous policy accepted: %q", raw)
		}
	}
}
