//go:build windows

package winprovision

import (
	"fmt"
	"testing"

	"golang.org/x/sys/windows"
)

func TestProtectedFileACLAcceptsOnlyFullAccessForDedicatedBroker(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	broker, err := windows.StringToSid("S-1-5-80-1-2-3-4-5")
	if err != nil {
		t.Fatal(err)
	}
	worker, err := windows.StringToSid("S-1-5-80-5-4-3-2-1")
	if err != nil {
		t.Fatal(err)
	}
	for _, mask := range []string{"GA", "0x001F01FF"} {
		t.Run(mask, func(t *testing.T) {
			sd, err := windows.SecurityDescriptorFromString(fmt.Sprintf("O:%sD:P(D;;%s;;;%s)(A;;%s;;;%s)", broker, mask, worker, mask, broker))
			if err != nil {
				t.Fatal(err)
			}
			owner, valid := secretSecurity(sd, broker, worker)
			if !owner || !valid {
				t.Fatalf("canonical broker/worker file ACL rejected: owner=%t valid=%t", owner, valid)
			}
			if aclStrict(sd, []*windows.SID{broker}, worker) && mask == "0x001F01FF" {
				t.Fatal("service ACL admitted file-mapped rights")
			}
		})
	}
}

func TestProtectedFileACLRejectsPrivilegeBroadening(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	broker, _ := windows.StringToSid("S-1-5-80-1-2-3-4-5")
	worker, _ := windows.StringToSid("S-1-5-80-5-4-3-2-1")
	user, _ := windows.StringToSid("S-1-5-21-1-2-3-1001")
	cases := map[string]string{
		"worker allowed":      fmt.Sprintf("O:%sD:P(A;;GA;;;%s)(A;;GA;;;%s)", broker, broker, worker),
		"missing worker deny": fmt.Sprintf("O:%sD:P(A;;GA;;;%s)", broker, broker),
		"extra user access":   fmt.Sprintf("O:%sD:P(D;;GA;;;%s)(A;;GA;;;%s)(A;;GR;;;%s)", broker, worker, broker, user),
		"inherited access":    fmt.Sprintf("O:%sD:P(D;ID;GA;;;%s)(A;;GA;;;%s)", broker, worker, broker),
		"wrong owner":         fmt.Sprintf("O:%sD:P(D;;GA;;;%s)(A;;GA;;;%s)", user, worker, broker),
		"unprotected DACL":    fmt.Sprintf("O:%sD:(D;;GA;;;%s)(A;;GA;;;%s)", broker, worker, broker),
		"partial broker":      fmt.Sprintf("O:%sD:P(D;;GA;;;%s)(A;;GR;;;%s)", broker, worker, broker),
	}
	for name, descriptor := range cases {
		t.Run(name, func(t *testing.T) {
			sd, err := windows.SecurityDescriptorFromString(descriptor)
			if err != nil {
				t.Fatal(err)
			}
			_, valid := secretSecurity(sd, broker, worker)
			if valid {
				t.Fatal("unsafe file ACL accepted")
			}
		})
	}
}

func TestDedicatedServiceIdentityRequiresSeparateVirtualAccounts(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	broker, _ := windows.StringToSid("S-1-5-80-1-2-3-4-5")
	worker, _ := windows.StringToSid("S-1-5-80-5-4-3-2-1")
	currentUser, _ := windows.StringToSid("S-1-5-21-1-2-3-1001")
	system, _ := windows.StringToSid("S-1-5-18")
	if !dedicatedServiceSIDs(broker, worker) {
		t.Fatal("distinct virtual service accounts rejected")
	}
	for _, tc := range [][2]*windows.SID{
		{broker, broker}, {worker, worker}, {broker, currentUser}, {currentUser, worker},
		{system, worker}, {broker, system}, {nil, worker}, {broker, nil},
	} {
		if dedicatedServiceSIDs(tc[0], tc[1]) {
			t.Fatalf("unseparated or same-user account accepted: %v %v", tc[0], tc[1])
		}
	}
}
