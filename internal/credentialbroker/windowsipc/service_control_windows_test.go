//go:build windows

package windowsipc

import (
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func TestBrokerServiceMetadataRightsDoNotGrantLifecycleAuthority(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	p := servicePolicyFixture()
	sd, err := BrokerServiceDescriptor(p.BrokerSID, p.ControllerSID)
	if err != nil || VerifyBrokerServiceDescriptor(sd, p.BrokerSID, p.ControllerSID) != nil {
		t.Fatalf("metadata readers refused: %v", err)
	}
	if ServiceQueryRights&(windows.SERVICE_CHANGE_CONFIG|windows.SERVICE_START|windows.SERVICE_STOP|windows.DELETE|windows.WRITE_DAC|windows.WRITE_OWNER) != 0 {
		t.Fatal("metadata rights contain mutation authority")
	}
	raw := sd.String()
	for _, unsafe := range []string{
		"O:SYD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;" + p.BrokerSID + ")(A;;0x5;;;" + p.ControllerSID + ")",
		strings.Replace(raw, p.ControllerSID, p.WorkerSID, 1),
		strings.Replace(raw, "D:P", "D:", 1),
	} {
		changed, err := windows.SecurityDescriptorFromString(unsafe)
		if err != nil {
			t.Fatal(err)
		}
		if VerifyBrokerServiceDescriptor(changed, p.BrokerSID, p.ControllerSID) == nil {
			t.Fatalf("unsafe service ACL accepted: %s", unsafe)
		}
	}
}
