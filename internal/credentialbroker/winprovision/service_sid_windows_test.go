//go:build windows

package winprovision

import (
	"errors"
	"testing"
)

func TestNativeServiceSIDsAreIndependentBeforeRegistration(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	broker, err := nativeServiceSID("CodeMCPCredentialBroker")
	if err != nil {
		t.Fatal(err)
	}
	worker, err := nativeServiceSID("CodeMCPWorkerHelper")
	if err != nil || !dedicatedServiceSIDs(broker, worker) {
		t.Fatalf("OS did not derive separate service identities: %v", err)
	}
	if _, err := nativeServiceSID("UnreviewedService"); !errors.Is(err, ErrUnsafe) {
		t.Fatal("unapproved service identity accepted")
	}
}
