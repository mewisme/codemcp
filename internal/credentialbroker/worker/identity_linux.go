//go:build linux

package worker

import (
	"os"
)

func verifyServiceIdentity(cfg Config) error {
	if cfg.BrokerUID == 0 || cfg.ControllerUID == 0 || cfg.BrokerGID == 0 || cfg.ControllerGID == 0 ||
		cfg.BrokerUID == cfg.ControllerUID || cfg.BrokerGID == cfg.ControllerGID ||
		uint32(os.Getuid()) != cfg.BrokerUID || uint32(os.Geteuid()) != cfg.BrokerUID ||
		uint32(os.Getgid()) != cfg.BrokerGID || uint32(os.Getegid()) != cfg.BrokerGID {
		return ErrIdentity
	}
	return nil
}
