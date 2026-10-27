package windowsipc

import (
	"encoding/json"
	"testing"
)

func TestHelperPolicyPinsIndependentStorageAndController(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	p := servicePolicyFixture()
	p.ServiceName = WorkerHelperServiceName
	p.BrokerSID, p.ControllerSID = p.WorkerSID, p.BrokerSID
	p.WorkerSID = "S-1-5-21-10-20-30-1002"
	p.PipeName = `\\.\pipe\codemcp-worker-helper`
	p.KeyFile, p.JournalDir = WorkerHelperKeyDirectory+"inspection.key", WorkerHelperJournalPath
	data, _ := json.Marshal(p)
	got, err := DecodeServicePolicy(data)
	if err != nil || got != p || len(got.Config().Key) != 0 || len(got.Config().WorkerGrantKey) != 0 {
		t.Fatalf("helper policy lost role binding: %+v %v", got, err)
	}
	for _, change := range []func(*ServicePolicy){
		func(p *ServicePolicy) { p.JournalDir = BrokerJournalPath },
		func(p *ServicePolicy) { p.KeyFile = BrokerKeyDirectory + "inspection.key" },
		func(p *ServicePolicy) { p.WorkerSID = p.BrokerSID },
		func(p *ServicePolicy) { p.WorkerSID = p.ControllerSID },
		func(p *ServicePolicy) { p.ControllerSID = p.BrokerSID },
	} {
		bad := p
		change(&bad)
		data, _ := json.Marshal(bad)
		if _, err := DecodeServicePolicy(data); err == nil {
			t.Fatal("helper policy admitted shared principal or broker storage")
		}
	}
}
