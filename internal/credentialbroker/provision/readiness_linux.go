//go:build linux

package provision

import (
	"errors"
	"os/user"
	"strconv"
)

func verifyReadiness(req ReadinessRequest) (ReadinessReport, error) {
	return verifyReadinessWithPrincipal(req, func(uid int) (string, error) {
		account, err := user.LookupId(strconv.Itoa(uid))
		if err != nil {
			return "", err
		}
		if account.Uid != strconv.Itoa(uid) {
			return "", ErrIdentity
		}
		group, err := user.LookupGroupId(account.Gid)
		if err != nil || group.Gid != account.Gid {
			return "", ErrIdentity
		}
		return account.Gid, nil
	})
}

func verifyReadinessWithPrincipal(req ReadinessRequest, lookup func(int) (string, error)) (ReadinessReport, error) {
	report := ReadinessReport{Operation: req.Operation}
	if !req.InspectionAcknowledged {
		return report, ErrInspectionAcknowledgementRequired
	}
	if req.Operation != Install && req.Operation != Repair && req.Operation != Uninstall {
		return report, ErrUnsupported
	}
	cfg := req.Storage
	if cfg.BrokerUID <= 0 || cfg.ControllerUID <= 0 || cfg.WorkerUID <= 0 ||
		cfg.BrokerUID == cfg.ControllerUID || cfg.BrokerUID == cfg.WorkerUID || cfg.ControllerUID == cfg.WorkerUID {
		return report, ErrIdentity
	}
	if lookup == nil {
		return report, ErrIdentity
	}
	groups := make(map[string]bool, 3)
	for _, uid := range []int{cfg.BrokerUID, cfg.ControllerUID, cfg.WorkerUID} {
		gid, err := lookup(uid)
		if err != nil {
			return report, errors.Join(ErrIdentity, err)
		}
		if gid == "" || gid == "0" || groups[gid] {
			return report, ErrIdentity
		}
		groups[gid] = true
	}
	report.IdentityVerified = true
	if err := ValidateStorage(cfg); err != nil {
		return report, err
	}
	report.StorageVerified = true
	report.PrerequisitesVerified = true
	return report, nil
}
