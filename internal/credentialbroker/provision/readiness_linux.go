//go:build linux

package provision

import (
	"errors"
	"os/user"
	"strconv"
)

type principalGroups struct {
	primary int
	members []int
}

func verifyReadiness(req ReadinessRequest) (ReadinessReport, error) {
	return verifyReadinessWithPrincipal(req, func(uid int) (principalGroups, error) {
		account, err := user.LookupId(strconv.Itoa(uid))
		if err != nil {
			return principalGroups{}, err
		}
		if account.Uid != strconv.Itoa(uid) {
			return principalGroups{}, ErrIdentity
		}
		group, err := user.LookupGroupId(account.Gid)
		if err != nil || group.Gid != account.Gid {
			return principalGroups{}, ErrIdentity
		}
		primary, err := strconv.Atoi(account.Gid)
		if err != nil {
			return principalGroups{}, ErrIdentity
		}
		groupIDs, err := account.GroupIds()
		if err != nil {
			return principalGroups{}, err
		}
		groups := principalGroups{primary: primary}
		for _, groupID := range groupIDs {
			gid, err := strconv.Atoi(groupID)
			if err != nil || gid <= 0 {
				return principalGroups{}, ErrIdentity
			}
			groups.members = append(groups.members, gid)
		}
		return groups, nil
	})
}

func verifyReadinessWithPrincipal(req ReadinessRequest, lookup func(int) (principalGroups, error)) (ReadinessReport, error) {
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
	groups := make(map[int]bool, 3)
	accounts := make([]principalGroups, 0, 3)
	for _, uid := range []int{cfg.BrokerUID, cfg.ControllerUID, cfg.WorkerUID} {
		principal, err := lookup(uid)
		if err != nil {
			return report, errors.Join(ErrIdentity, err)
		}
		if principal.primary <= 0 || groups[principal.primary] {
			return report, ErrIdentity
		}
		groups[principal.primary] = true
		accounts = append(accounts, principal)
	}
	for _, principal := range accounts {
		for _, gid := range principal.members {
			if gid <= 0 || (groups[gid] && gid != principal.primary) {
				return report, ErrIdentity
			}
		}
	}
	report.IdentityVerified = true
	if err := ValidateStorage(cfg); err != nil {
		return report, err
	}
	report.StorageVerified = true
	report.PrerequisitesVerified = true
	return report, nil
}
