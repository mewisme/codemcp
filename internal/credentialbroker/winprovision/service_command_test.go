package winprovision

import (
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

func TestBrokerServiceCommandUsesTheProtectedPolicy(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	resources, _ := (Proposal{Operation: Install}).resources()
	broker, worker := resources[2], resources[3]
	want := `"` + broker.Image + `" --service-policy=` + windowsipc.ServicePolicyPath
	args := serviceArguments(broker)
	if serviceCommand(broker) != want || len(args) != 1 || args[0] != "--service-policy="+windowsipc.ServicePolicyPath {
		t.Fatal("broker service started without the pinned policy")
	}
	if len(serviceArguments(worker)) != 0 || serviceCommand(worker) != `"`+worker.Image+`"` {
		t.Fatal("unimplemented worker service inherited broker authority")
	}
	broker.Name = "OtherService"
	if len(serviceArguments(broker)) != 0 {
		t.Fatal("unreviewed service received protected policy")
	}
}
