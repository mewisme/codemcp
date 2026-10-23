//go:build linux || darwin

package shell

import (
	"errors"
	"os"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func validateBrokerWorkerSeparation(cfg credentialbroker.Config, principal NativeWorkerPrincipal) error {
	if cfg.BrokerUID <= 0 || cfg.ControllerUID <= 0 || cfg.BrokerUID == cfg.ControllerUID ||
		principal.UserID == 0 || principal.GroupID == 0 || principal.Token != 0 {
		return errors.New("native broker and controller require independent non-root OS identities")
	}
	if principal.UserID == uint32(cfg.BrokerUID) || principal.UserID == uint32(cfg.ControllerUID) ||
		principal.UserID == uint32(os.Geteuid()) {
		return errors.New("native worker OS principal must differ from broker and controller")
	}
	if cfg.SocketGID > 0 && principal.GroupID == uint32(cfg.SocketGID) {
		return errors.New("native worker must not inherit the protected broker socket group")
	}
	return nil
}
