//go:build linux || darwin

package worker

import (
	"os"
	"os/user"
	"strconv"
)

func knownUnixPrincipal(uid, gid uint32) bool {
	if uid == 0 || gid == 0 {
		return false
	}
	account, err := user.LookupId(strconv.FormatUint(uint64(uid), 10))
	if err != nil || account.Uid != strconv.FormatUint(uint64(uid), 10) ||
		account.Gid != strconv.FormatUint(uint64(gid), 10) {
		return false
	}
	group, err := user.LookupGroupId(strconv.FormatUint(uint64(gid), 10))
	return err == nil && group.Gid == account.Gid
}

func dedicatedUnixGroups(primary uint32, groups []int) bool {
	for _, group := range groups {
		if group < 0 || uint32(group) != primary {
			return false
		}
	}
	return true
}

func verifyUnixServiceIdentity(cfg Config) error {
	if cfg.BrokerSID != "" || cfg.ControllerSID != "" || cfg.HelperSID != "" || cfg.BrokerUID == 0 || cfg.ControllerUID == 0 || cfg.BrokerGID == 0 || cfg.ControllerGID == 0 ||
		cfg.BrokerUID == cfg.ControllerUID || cfg.BrokerGID == cfg.ControllerGID ||
		uint32(os.Getuid()) != cfg.BrokerUID || uint32(os.Geteuid()) != cfg.BrokerUID ||
		uint32(os.Getgid()) != cfg.BrokerGID || uint32(os.Getegid()) != cfg.BrokerGID ||
		!knownUnixPrincipal(cfg.BrokerUID, cfg.BrokerGID) ||
		!knownUnixPrincipal(cfg.ControllerUID, cfg.ControllerGID) {
		return ErrIdentity
	}
	groups, err := os.Getgroups()
	if err != nil || !dedicatedUnixGroups(cfg.BrokerGID, groups) {
		return ErrIdentity
	}
	return nil
}
