//go:build linux || darwin

package shell

import (
	"errors"
	"os"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func TestBrokerBackedNativeWorkerIdentityMustDifferFromBrokerAndController(t *testing.T) {
	controller := 51011
	broker := 51012
	worker := uint32(51013)
	if os.Geteuid() == int(worker) {
		worker++
	}
	cfg := credentialbroker.Config{BrokerUID: broker, ControllerUID: controller}
	for _, principal := range []NativeWorkerPrincipal{
		{UserID: uint32(broker), GroupID: 51020},
		{UserID: uint32(controller), GroupID: 51020},
		{UserID: 0, GroupID: 51020},
		{UserID: worker, GroupID: 0},
	} {
		if err := validateBrokerWorkerSeparation(cfg, principal); err == nil {
			t.Fatalf("shared broker/controller/invalid OS worker was accepted: %#v", principal)
		}
		if _, err := NewBrokerBackedNativeAgentLauncher(cfg, principal); !errors.Is(err, ErrProtectedBrokerNotReady) {
			t.Fatalf("unsafe broker-backed launcher was accepted: %#v err=%v", principal, err)
		}
	}
	if err := validateBrokerWorkerSeparation(cfg, NativeWorkerPrincipal{UserID: worker, GroupID: 51020}); err != nil {
		t.Fatalf("distinct worker principal was incorrectly denied: %v", err)
	}
}

func TestNativeWorkerCannotOwnProtectedBrokerSocketGroup(t *testing.T) {
	worker := uint32(51013)
	if worker == uint32(os.Geteuid()) {
		worker++
	}
	cfg := credentialbroker.Config{BrokerUID: 51012, ControllerUID: 51011, SocketGID: 51099}
	if err := validateBrokerWorkerSeparation(cfg, NativeWorkerPrincipal{UserID: worker, GroupID: uint32(cfg.SocketGID)}); err == nil {
		t.Fatal("native worker inherited the protected broker socket group")
	}
	if err := validateBrokerWorkerSeparation(cfg, NativeWorkerPrincipal{UserID: worker, GroupID: 51100}); err != nil {
		t.Fatalf("unrelated native worker group rejected: %v", err)
	}
}
