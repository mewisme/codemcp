//go:build linux || darwin

package shell

import (
	"context"
	"errors"
	"os"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func TestBrokerBackedNativeWorkerIdentityMustDifferFromBrokerAndController(t *testing.T) {
	if os.Getuid() == 0 || os.Getgid() == 0 {
		t.Skip("requires a dedicated non-root controller identity")
	}
	controller := os.Getuid()
	broker := 51012
	if broker == controller {
		broker++
	}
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
	group := uint32(51020)
	if group == uint32(os.Getgid()) {
		group++
	}
	if err := validateBrokerWorkerSeparation(cfg, NativeWorkerPrincipal{UserID: worker, GroupID: group}); err != nil {
		t.Fatalf("distinct worker principal was incorrectly denied: %v", err)
	}
}

func TestBrokerBackedNativeWorkerRejectsForeignControllerAndWrappedIDs(t *testing.T) {
	if os.Getuid() == 0 || os.Getgid() == 0 {
		t.Skip("requires a dedicated non-root controller identity")
	}
	controller := os.Getuid()
	broker := controller + 10
	principal := NativeWorkerPrincipal{UserID: uint32(controller + 20), GroupID: uint32(os.Getgid() + 20)}
	cfg := credentialbroker.Config{BrokerUID: broker, ControllerUID: controller, SocketGID: os.Getgid() + 11}
	tooLarge := uint64(^uint32(0)) + 1
	if err := validateBrokerWorkerSeparation(cfg, principal); err != nil {
		t.Fatalf("distinct configured controller and worker rejected: %v", err)
	}
	for _, mutate := range []func(*credentialbroker.Config, *NativeWorkerPrincipal){
		func(c *credentialbroker.Config, _ *NativeWorkerPrincipal) { c.ControllerUID++ },
		func(c *credentialbroker.Config, _ *NativeWorkerPrincipal) {
			c.ControllerUID = int(tooLarge)
		},
		func(c *credentialbroker.Config, _ *NativeWorkerPrincipal) { c.BrokerUID = int(tooLarge) },
		func(c *credentialbroker.Config, _ *NativeWorkerPrincipal) { c.SocketGID = int(tooLarge) },
		func(_ *credentialbroker.Config, p *NativeWorkerPrincipal) { p.GroupID = uint32(os.Getgid()) },
	} {
		copyConfig, copyPrincipal := cfg, principal
		mutate(&copyConfig, &copyPrincipal)
		if err := validateBrokerWorkerSeparation(copyConfig, copyPrincipal); err == nil {
			t.Fatalf("mismatched OS identity or overflow accepted: %+v %+v", copyConfig, copyPrincipal)
		}
	}
}

func TestBrokerReadinessCannotAuthorizeHostUIDOrGIDWorker(t *testing.T) {
	uid, gid := uint32(os.Geteuid()), uint32(os.Getegid())
	checks := 0
	gate := &NativeBrokerGate{
		config: credentialbroker.Config{BrokerUID: int(uid + 2), ControllerUID: int(uid + 3), SocketGID: int(gid + 4)},
		probe: func(context.Context, credentialbroker.Config) (credentialbroker.Status, error) {
			checks++
			return credentialbroker.Status{Version: credentialbroker.ProtocolVersion, State: "READY"}, nil
		},
	}
	for _, principal := range []NativeWorkerPrincipal{
		{UserID: uid, GroupID: gid + 1},
		{UserID: uid + 1, GroupID: gid},
		{UserID: uid + 2, GroupID: gid + 1},
		{UserID: uid + 3, GroupID: gid + 1},
	} {
		launcher := &osNativeWorkerLauncher{principal: principal, readiness: gate}
		if err := launcher.CheckNativeAdmission(context.Background()); err == nil {
			t.Fatalf("unsafe worker principal accepted forged broker readiness: %#v", principal)
		}
	}
	if checks != 0 {
		t.Fatalf("unsafe worker identity reached forged broker status: %d", checks)
	}
}

func TestNativeWorkerCannotOwnProtectedBrokerSocketGroup(t *testing.T) {
	if os.Getuid() == 0 || os.Getgid() == 0 {
		t.Skip("requires a dedicated non-root controller identity")
	}
	worker := uint32(51013)
	if worker == uint32(os.Geteuid()) {
		worker++
	}
	cfg := credentialbroker.Config{BrokerUID: 51012, ControllerUID: os.Getuid(), SocketGID: 51099}
	if cfg.BrokerUID == cfg.ControllerUID {
		cfg.BrokerUID++
	}
	if err := validateBrokerWorkerSeparation(cfg, NativeWorkerPrincipal{UserID: worker, GroupID: uint32(cfg.SocketGID)}); err == nil {
		t.Fatal("native worker inherited the protected broker socket group")
	}
	group := uint32(51100)
	if group == uint32(os.Getgid()) {
		group++
	}
	if err := validateBrokerWorkerSeparation(cfg, NativeWorkerPrincipal{UserID: worker, GroupID: group}); err != nil {
		t.Fatalf("unrelated native worker group rejected: %v", err)
	}
}
