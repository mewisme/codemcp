//go:build linux || darwin

package shell

import (
	"errors"
	"os"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func validateBrokerWorkerSeparation(cfg credentialbroker.Config, principal NativeWorkerPrincipal) error {
	if cfg.BrokerUID <= 0 || cfg.ControllerUID <= 0 || cfg.BrokerUID == cfg.ControllerUID ||
		uint64(cfg.BrokerUID) > uint64(^uint32(0)) || uint64(cfg.ControllerUID) > uint64(^uint32(0)) ||
		cfg.SocketGID < 0 || uint64(cfg.SocketGID) > uint64(^uint32(0)) ||
		principal.UserID == 0 || principal.GroupID == 0 || principal.Token != 0 {
		return errors.New("native broker and controller require independent non-root OS identities")
	}
	if cfg.ControllerUID != os.Getuid() || cfg.ControllerUID != os.Geteuid() ||
		os.Getgid() <= 0 || os.Getgid() != os.Getegid() {
		return errors.New("native broker controller must match the trusted process OS identity")
	}
	if principal.UserID == uint32(cfg.BrokerUID) || principal.UserID == uint32(cfg.ControllerUID) ||
		principal.UserID == uint32(os.Geteuid()) ||
		principal.GroupID == uint32(os.Getgid()) {
		return errors.New("native worker OS principal must differ from broker and controller")
	}
	if cfg.SocketGID > 0 && principal.GroupID == uint32(cfg.SocketGID) {
		return errors.New("native worker must not inherit the protected broker socket group")
	}
	return nil
}
