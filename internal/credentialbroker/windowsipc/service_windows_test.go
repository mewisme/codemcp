//go:build windows

package windowsipc

import (
	"errors"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsServiceRequiresDedicatedAccountAndActualSCMProcess(t *testing.T) {
	for _, sid := range []string{"S-1-5-18", "S-1-5-19", "S-1-5-20", "S-1-5-32-544", "S-1-1-0", "S-1-5-11", "S-1-5-21-10-20-30-500", "S-1-5-21-10-20-30-999"} {
		if dedicatedBrokerSID(sid) {
			t.Fatalf("shared or privileged principal accepted: %s", sid)
		}
	}
	for _, sid := range []string{"S-1-5-21-10-20-30-1001", "S-1-5-80-10-20-30-40-50"} {
		if !dedicatedBrokerSID(sid) {
			t.Fatalf("dedicated principal rejected: %s", sid)
		}
	}
	principal, err := windows.StringToSid("S-1-5-21-10-20-30-1001")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		pid  uint32
	}{{"", 1}, {"broker.test", 0}, {"unprovisioned-service-name", 1}} {
		if !errors.Is(verifyBrokerService(tc.name, principal, tc.pid), ErrDenied) {
			t.Fatal("unregistered or invalid service passed SCM check")
		}
	}
}
