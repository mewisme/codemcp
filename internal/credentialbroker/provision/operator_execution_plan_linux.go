//go:build linux

package provision

import (
	"errors"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

type linuxProvisionProbe struct {
	userByName        func(string) (*user.User, error)
	userByID          func(string) (*user.User, error)
	groupByName       func(string) (*user.Group, error)
	groupByID         func(string) (*user.Group, error)
	groupIDs          func(*user.User) ([]string, error)
	getent            func(string, string) (string, bool, error)
	lstat             func(string) (os.FileInfo, error)
	readFile          func(string, int64) ([]byte, error)
	readDir           func(string) ([]os.DirEntry, error)
	systemdShow       func() ([]byte, error)
	processStatus     func(int) ([]byte, error)
	helperSystemdShow func() ([]byte, error)
}

func buildLinuxOperatorProvisioningPlan(req OperatorPreviewRequest) (LinuxProvisioningPlan, error) {
	return buildLinuxPlanWithProbe(req, linuxProvisionProbe{
		userByName: user.Lookup, userByID: user.LookupId,
		groupByName: user.LookupGroup, groupByID: user.LookupGroupId,
		groupIDs:          func(u *user.User) ([]string, error) { return u.GroupIds() },
		getent:            linuxGetentRecord,
		lstat:             os.Lstat,
		readFile:          linuxReadProtectedFile,
		readDir:           os.ReadDir,
		systemdShow:       linuxSystemdShow,
		processStatus:     linuxProcessStatus,
		helperSystemdShow: linuxWorkerHelperSystemdShow,
	})
}

func buildLinuxPlanWithProbe(req OperatorPreviewRequest, probe linuxProvisionProbe) (LinuxProvisioningPlan, error) {
	if probe.userByName == nil || probe.userByID == nil || probe.groupByName == nil ||
		probe.groupByID == nil || probe.groupIDs == nil || probe.getent == nil || probe.lstat == nil {
		return LinuxProvisioningPlan{}, ErrIdentity
	}
	if pathsOverlap(linuxBrokerServiceUnit, req.Storage.StorageRoot) {
		return LinuxProvisioningPlan{}, ErrUnsafePath
	}
	for _, root := range req.OperatorConfigRoots {
		if pathsOverlap(root, linuxBrokerServiceUnit) {
			return LinuxProvisioningPlan{}, ErrUnsafePath
		}
	}

	plan := LinuxProvisioningPlan{
		Operation: req.Operation, Platform: req.Platform, ReadOnly: true,
		OperatorApprovalRequired: true, ExecutionSupported: false,
		Unit:  LinuxServiceUnit{Path: linuxBrokerServiceUnit},
		Steps: make([]LinuxProvisioningStep, 0, 16),
	}
	principals := []ExpectedPrincipal{req.Principals.Broker, req.Principals.Controller, req.Principals.Worker}
	principalPresent := make([]bool, len(principals))
	principalGroups := make([][]int, len(principals))
	ownedGroups := map[int]bool{}
	for _, principal := range principals {
		ownedGroups[principal.GID] = true
	}
	for i, principal := range principals {
		present, groups, err := inspectLinuxPrincipal(principal, probe)
		if err != nil {
			return LinuxProvisioningPlan{}, err
		}
		for _, gid := range groups {
			if gid == 0 || (ownedGroups[gid] && gid != principal.GID) {
				return LinuxProvisioningPlan{}, ErrIdentity
			}
		}
		principalPresent[i], principalGroups[i] = present, groups
		kind := StepCreatePrincipal
		if present {
			kind = StepVerifyPrincipal
		}
		if req.Operation != Uninstall {
			plan.Steps = append(plan.Steps, LinuxProvisioningStep{
				Kind: kind, Target: principal.Account, Principal: principal,
			})
		}
	}
	dirs := []OperatorDirectory{
		{Path: req.Runtime.Broker, Owner: req.Principals.Broker, Mode: "0700"},
		{Path: req.Runtime.Controller, Owner: req.Principals.Controller, Mode: "0700"},
		{Path: req.Runtime.Worker, Owner: req.Principals.Worker, Mode: "0700"},
		{Path: req.Storage.StorageRoot, Owner: req.Principals.Broker, Mode: "0700"},
	}
	directoryPresent := make([]bool, len(dirs))
	for i, dir := range dirs {
		present, err := inspectLinuxDirectory(dir, probe.lstat)
		if err != nil {
			return LinuxProvisioningPlan{}, err
		}
		directoryPresent[i] = present
	}
	if req.SocketAccess != nil {
		inspection, err := inspectLinuxSocketAccess(req, probe, principalPresent, principalGroups)
		if err != nil {
			return LinuxProvisioningPlan{}, err
		}
		plan.SocketAccess = &inspection
		if req.Operation != Uninstall {
			plan.Steps = append(plan.Steps, LinuxProvisioningStep{
				Kind: StepReviewSocketGroup, Target: req.SocketAccess.Group,
				Group: req.SocketAccess.Group, GroupGID: req.SocketAccess.GID,
			})
		}
	}
	if req.Operation != Uninstall {
		for i, dir := range dirs {
			kind := StepCreateDirectory
			if directoryPresent[i] {
				kind = StepVerifyDirectory
			}
			plan.Steps = append(plan.Steps, LinuxProvisioningStep{
				Kind: kind, Target: dir.Path, Principal: dir.Owner, Mode: dir.Mode,
			})
		}
		if access := req.SocketAccess; access != nil {
			kind := StepCreateDirectory
			if plan.SocketAccess.DirectoryPresent {
				kind = StepVerifyDirectory
			}
			plan.Steps = append(plan.Steps, LinuxProvisioningStep{
				Kind: kind, Target: filepath.Dir(access.Path),
				Principal: req.Principals.Broker, Mode: "02710",
				Group: access.Group, GroupGID: access.GID,
			})
			plan.Steps = append(plan.Steps, LinuxProvisioningStep{
				Kind: StepReviewSocket, Target: access.Path, Mode: "0660",
			})
		}
	}
	unit, err := inspectLinuxBrokerUnitSources(req, probe)
	if err != nil {
		return LinuxProvisioningPlan{}, err
	}
	plan.Unit = unit
	if unit.runtimePolicy != nil && unit.runtimePolicy.Worker != nil && req.Operation != Uninstall {
		path := unit.runtimePolicy.Worker.NonceDir
		present, err := inspectLinuxDirectory(OperatorDirectory{Path: path, Owner: req.Principals.Broker}, probe.lstat)
		if err != nil {
			return LinuxProvisioningPlan{}, err
		}
		kind := StepCreateDirectory
		if present {
			kind = StepVerifyDirectory
		}
		plan.Steps = append(plan.Steps, LinuxProvisioningStep{Kind: kind, Target: path, Principal: req.Principals.Broker, Mode: "0700"})
	}
	if req.WorkerHelper != nil {
		helper, err := inspectLinuxWorkerHelper(*req.WorkerHelper, req, probe)
		if err != nil {
			return LinuxProvisioningPlan{}, err
		}
		plan.WorkerHelper = &helper
		kind := StepReviewUnit
		if req.Operation == Uninstall {
			kind = StepReviewShutdown
		} else {
			for _, directory := range []struct {
				path     string
				verified bool
				owner    ExpectedPrincipal
				mode     string
				group    ExpectedPrincipal
			}{
				{helper.SocketDirectory, helper.SocketDirectoryVerified, ExpectedPrincipal{Account: "root"}, "0710", req.Principals.Broker},
				{helper.ReplayDirectory, helper.ReplayDirectoryVerified, ExpectedPrincipal{Account: "root"}, "0700", ExpectedPrincipal{}},
				{helper.StagingParent, helper.StagingParentVerified, req.Principals.Controller, "0711", req.Principals.Broker},
				{helper.LeaseDirectory, helper.LeaseDirectoryVerified, req.Principals.Broker, "0700", ExpectedPrincipal{}},
			} {
				dirKind := StepCreateDirectory
				if directory.verified {
					dirKind = StepVerifyDirectory
				}
				plan.Steps = append(plan.Steps, LinuxProvisioningStep{Kind: dirKind, Target: directory.path, Principal: directory.owner,
					Mode: directory.mode, Group: directory.group.Account, GroupGID: directory.group.GID})
			}
			plan.Steps = append(plan.Steps, LinuxProvisioningStep{Kind: StepReviewSocket, Target: req.WorkerHelper.SocketPath,
				Principal: ExpectedPrincipal{Account: "root"}, Mode: "0660", Group: req.Principals.Broker.Account, GroupGID: req.Principals.Broker.GID})
		}
		if process := helper.Process; process != nil {
			stateKind := StepCreateDirectory
			if process.StateDirectoryVerified {
				stateKind = StepVerifyDirectory
			}
			if req.Operation != Uninstall {
				plan.Steps = append(plan.Steps, LinuxProvisioningStep{Kind: stateKind, Target: process.Config.StateDirectory,
					Principal: ExpectedPrincipal{Account: "root"}, Mode: "0700"})
			}
			plan.Steps = append(plan.Steps, LinuxProvisioningStep{Kind: StepReviewCgroup, Target: process.Config.CgroupRoot,
				Principal: ExpectedPrincipal{Account: "root"}})
		}
		plan.Steps = append(plan.Steps, LinuxProvisioningStep{Kind: kind, Target: linuxWorkerHelperUnit, Mode: "0644"})
	}
	if unit.BinaryVerified && unit.ContentVerified && unit.PolicyOriginVerified {
		plan.Unit = attestLinuxEffectiveUnit(req, probe, unit, principalPresent[0], principalGroups[0])
	}
	unitStep := StepReviewUnit
	if req.Operation == Uninstall {
		unitStep = StepReviewShutdown
	}
	plan.Steps = append(plan.Steps, LinuxProvisioningStep{Kind: unitStep, Target: linuxBrokerServiceUnit, Mode: "0644"})
	for _, path := range []string{req.Storage.KeyPath, req.Storage.DatabasePath, req.Storage.DatabasePath + "-wal", req.Storage.DatabasePath + "-shm"} {
		plan.Steps = append(plan.Steps, LinuxProvisioningStep{Kind: StepPreserveArtifact, Target: path})
	}
	return plan, nil
}

func inspectLinuxPrincipal(expected ExpectedPrincipal, probe linuxProvisionProbe) (bool, []int, error) {
	account, accountErr := probe.userByName(expected.Account)
	uidRecord, uidErr := probe.userByID(strconv.Itoa(expected.UID))
	group, groupErr := probe.groupByName(expected.Account)
	gidRecord, gidErr := probe.groupByID(strconv.Itoa(expected.GID))
	for _, err := range []error{accountErr, uidErr, groupErr, gidErr} {
		if err != nil && !linuxLookupAbsent(err) {
			return false, nil, errors.Join(ErrIdentity, err)
		}
	}
	if accountErr == nil && uidErr == nil && groupErr == nil && gidErr == nil {
		if account == nil || uidRecord == nil || group == nil || gidRecord == nil ||
			account.Username != expected.Account || uidRecord.Username != expected.Account ||
			account.Uid != strconv.Itoa(expected.UID) || uidRecord.Uid != account.Uid ||
			account.Gid != strconv.Itoa(expected.GID) ||
			account.HomeDir != "/nonexistent" || uidRecord.HomeDir != "/nonexistent" ||
			group.Name != expected.Account || gidRecord.Name != expected.Account ||
			group.Gid != account.Gid || gidRecord.Gid != account.Gid {
			return false, nil, ErrIdentity
		}
		if err := verifyLinuxPrincipalNSS(expected, true, probe.getent); err != nil {
			return false, nil, err
		}
		groupIDs, err := probe.groupIDs(account)
		if err != nil {
			return false, nil, errors.Join(ErrIdentity, err)
		}
		ids := make([]int, 0, len(groupIDs))
		for _, groupID := range groupIDs {
			gid, err := strconv.Atoi(groupID)
			if err != nil || gid <= 0 {
				return false, nil, ErrIdentity
			}
			ids = append(ids, gid)
		}
		return true, ids, nil
	}
	if linuxLookupAbsent(accountErr) && linuxLookupAbsent(uidErr) &&
		linuxLookupAbsent(groupErr) && linuxLookupAbsent(gidErr) {
		if err := verifyLinuxPrincipalNSS(expected, false, probe.getent); err != nil {
			return false, nil, err
		}
		return false, nil, nil
	}
	return false, nil, ErrIdentity
}

func linuxLookupAbsent(err error) bool {
	if err == nil {
		return false
	}
	var missingUser user.UnknownUserError
	var missingUID user.UnknownUserIdError
	var missingGroup user.UnknownGroupError
	var missingGID user.UnknownGroupIdError
	return errors.Is(err, os.ErrNotExist) || errors.As(err, &missingUser) ||
		errors.As(err, &missingUID) || errors.As(err, &missingGroup) || errors.As(err, &missingGID)
}

func inspectLinuxDirectory(dir OperatorDirectory, lstat func(string) (os.FileInfo, error)) (bool, error) {
	if !canonicalOperatorPath(dir.Path) || lstat == nil {
		return false, ErrUnsafePath
	}
	current := "/"
	parts := strings.Split(strings.TrimPrefix(dir.Path, "/"), "/")
	for i := -1; i < len(parts); i++ {
		if i >= 0 {
			current = filepath.Join(current, parts[i])
		}
		info, err := lstat(current)
		if errors.Is(err, os.ErrNotExist) &&
			(current == "/run/codemcp" || strings.HasPrefix(current, "/run/codemcp/") ||
				current == "/var/lib/codemcp" || strings.HasPrefix(current, "/var/lib/codemcp/")) {
			return false, nil
		}
		if err != nil {
			return false, errors.Join(ErrUnsafePath, err)
		}
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok || !info.IsDir() || info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
			return false, fmt.Errorf("%w: unsafe directory ancestor %q", ErrUnsafePath, current)
		}
		if i == len(parts)-1 {
			if st.Uid != uint32(dir.Owner.UID) || st.Gid != uint32(dir.Owner.GID) || info.Mode().Perm() != 0700 {
				return false, fmt.Errorf("%w: private directory %q has unexpected owner or mode", ErrUnsafePath, dir.Path)
			}
			return true, nil
		}
		if st.Uid != 0 || st.Gid != 0 || info.Mode().Perm()&0022 != 0 {
			return false, fmt.Errorf("%w: directory ancestor %q is not root-controlled", ErrUnsafePath, current)
		}
	}
	return false, ErrUnsafePath
}

func inspectLinuxUnit(lstat func(string) (os.FileInfo, error)) (bool, error) {
	for _, parent := range []string{"/etc", "/etc/systemd", "/etc/systemd/system"} {
		info, err := lstat(parent)
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		if err != nil {
			return false, errors.Join(ErrUnsafePath, err)
		}
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok || !info.IsDir() || st.Uid != 0 || st.Gid != 0 ||
			info.Mode().Perm()&0022 != 0 {
			return false, fmt.Errorf("%w: systemd unit parent %q is not root-controlled", ErrUnsafePath, parent)
		}
	}
	info, err := lstat(linuxBrokerServiceUnit)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, errors.Join(ErrUnsafePath, err)
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.Mode().IsRegular() || st.Uid != 0 || st.Gid != 0 ||
		st.Nlink != 1 || info.Mode().Perm() != 0644 ||
		info.Mode()&os.ModeSetuid != 0 || info.Mode()&os.ModeSetgid != 0 || info.Mode()&os.ModeSticky != 0 {
		return false, fmt.Errorf("%w: systemd unit %q has unexpected owner or mode", ErrUnsafePath, linuxBrokerServiceUnit)
	}
	return true, nil
}
