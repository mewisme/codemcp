package winprovision

import (
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

func protectedServicePolicies() (windowsipc.ServicePolicy, windowsipc.ServicePolicy) {
	broker := windowsipc.ServicePolicy{Version: 1, ServiceName: windowsipc.BrokerServiceName,
		PipeName: `\\.\pipe\codemcp-broker`, BrokerSID: "S-1-5-80-1-2-3-4-5",
		ControllerSID: "S-1-5-21-10-20-30-1001", WorkerSID: "S-1-5-21-10-20-30-1002",
		BrokerImageSHA256: strings.Repeat("a", 64), JournalDir: windowsipc.BrokerJournalPath,
		KeyFile: windowsipc.BrokerKeyDirectory + "inspection.key",
		Scope:   windowsipc.Scope{Domain: "workspace", Account: "operator", Name: "inspect"}}
	helper := broker
	helper.ServiceName = windowsipc.WorkerHelperServiceName
	helper.PipeName = `\\.\pipe\codemcp-worker-helper`
	helper.BrokerSID = "S-1-5-80-5-4-3-2-1"
	helper.ControllerSID = broker.BrokerSID
	helper.BrokerImageSHA256 = strings.Repeat("b", 64)
	helper.JournalDir = windowsipc.WorkerHelperJournalPath
	helper.KeyFile = windowsipc.WorkerHelperKeyDirectory + "inspection.key"
	return broker, helper
}

func TestServicePoliciesKeepBrokerHelperAndWorkerPrincipalsSeparate(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	broker, helper := protectedServicePolicies()
	if err := validateServicePolicies(broker, helper, broker.BrokerSID, helper.BrokerSID); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*windowsipc.ServicePolicy, *windowsipc.ServicePolicy){
		"worker is helper":          func(b, h *windowsipc.ServicePolicy) { b.WorkerSID, h.WorkerSID = h.BrokerSID, h.BrokerSID },
		"operator is helper":        func(b, h *windowsipc.ServicePolicy) { b.ControllerSID = h.BrokerSID },
		"foreign helper controller": func(b, h *windowsipc.ServicePolicy) { h.ControllerSID = b.ControllerSID },
		"foreign worker":            func(_ *windowsipc.ServicePolicy, h *windowsipc.ServicePolicy) { h.WorkerSID = "S-1-5-21-10-20-30-1003" },
		"shared pipe":               func(b, h *windowsipc.ServicePolicy) { h.PipeName = b.PipeName },
		"pipe case alias": func(b, h *windowsipc.ServicePolicy) {
			h.PipeName = `\\.\pipe\` + strings.ToUpper(strings.TrimPrefix(b.PipeName, `\\.\pipe\`))
		},
		"shared executable":             func(b, h *windowsipc.ServicePolicy) { h.BrokerImageSHA256 = b.BrokerImageSHA256 },
		"broker journal used by helper": func(b, h *windowsipc.ServicePolicy) { h.JournalDir = b.JournalDir },
		"broker key used by helper":     func(b, h *windowsipc.ServicePolicy) { h.KeyFile = b.KeyFile },
		"reversed service roles":        func(b, h *windowsipc.ServicePolicy) { *b, *h = *h, *b },
	} {
		t.Run(name, func(t *testing.T) {
			b, h := broker, helper
			change(&b, &h)
			if validateServicePolicies(b, h, broker.BrokerSID, helper.BrokerSID) == nil {
				t.Fatal("cross-principal authority drift accepted")
			}
		})
	}
	if validateServicePolicies(broker, helper, helper.BrokerSID, broker.BrokerSID) == nil {
		t.Fatal("policies accepted without matching OS service identities")
	}
}
