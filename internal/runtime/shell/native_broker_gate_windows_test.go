//go:build windows

package shell

import (
	"errors"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"golang.org/x/sys/windows"
)

func TestWindowsBrokerGateRejectsControllerTokenAsWorker(t *testing.T) {
	controllerToken := windows.GetCurrentProcessToken()
	operator, err := controllerToken.GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	cfg := credentialbroker.Config{
		BrokerSID:     "S-1-5-18",
		ControllerSID: operator.User.Sid.String(),
	}
	worker := NativeWorkerPrincipal{Token: uintptr(controllerToken)}
	if err := validateBrokerWorkerSeparation(cfg, worker); err == nil {
		t.Fatal("native worker was allowed to reuse the trusted controller token")
	}
	if _, err := NewBrokerBackedNativeAgentLauncher(cfg, worker); !errors.Is(err, ErrProtectedBrokerNotReady) {
		t.Fatalf("broker-backed launcher accepted a controller-identity worker: %v", err)
	}
	if err := validateBrokerWorkerSeparation(cfg, NativeWorkerPrincipal{}); err == nil {
		t.Fatal("worker was admitted without a broker-owned process token")
	}
}

func TestWindowsBrokerGateRefusesUntrustedWorkerToken(t *testing.T) {
	operator, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	cfg := credentialbroker.Config{
		BrokerSID:     "S-1-5-18",
		ControllerSID: operator.User.Sid.String(),
	}
	principal := NativeWorkerPrincipal{Token: 1}
	if err := validateBrokerWorkerSeparation(cfg, principal); err == nil {
		t.Fatal("an invalid broker-issued worker token passed principal validation")
	}
	if _, err := NewBrokerBackedNativeAgentLauncher(cfg, principal); !errors.Is(err, ErrProtectedBrokerNotReady) {
		t.Fatalf("launcher did not fail closed for a forged token: %v", err)
	}
}
