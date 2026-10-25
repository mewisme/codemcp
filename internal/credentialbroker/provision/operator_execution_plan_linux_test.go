//go:build linux

package provision

import (
	"encoding/json"
	"errors"
	"os"
	"os/user"
	"reflect"
	"strconv"
	"syscall"
	"testing"
	"time"
)

type provisioningFileInfo struct {
	mode os.FileMode
	uid  uint32
	gid  uint32
	link uint64
}

func (f provisioningFileInfo) Name() string       { return "fixture" }
func (f provisioningFileInfo) Size() int64        { return 0 }
func (f provisioningFileInfo) Mode() os.FileMode  { return f.mode }
func (f provisioningFileInfo) ModTime() time.Time { return time.Time{} }
func (f provisioningFileInfo) IsDir() bool        { return f.mode.IsDir() }
func (f provisioningFileInfo) Sys() any {
	return &syscall.Stat_t{Uid: f.uid, Gid: f.gid, Nlink: f.link}
}

func linuxPlanProbe(req OperatorPreviewRequest, present, unit bool) linuxProvisionProbe {
	principals := []ExpectedPrincipal{req.Principals.Broker, req.Principals.Controller, req.Principals.Worker}
	lookup := func(name string) (*user.User, error) {
		if present {
			for _, p := range principals {
				if name == p.Account || name == strconv.Itoa(p.UID) {
					return &user.User{Username: p.Account, Uid: strconv.Itoa(p.UID), Gid: strconv.Itoa(p.GID)}, nil
				}
			}
		}
		return nil, os.ErrNotExist
	}
	groupLookup := func(name string) (*user.Group, error) {
		if present {
			for _, p := range principals {
				if name == p.Account || name == strconv.Itoa(p.GID) {
					return &user.Group{Name: p.Account, Gid: strconv.Itoa(p.GID)}, nil
				}
			}
		}
		return nil, os.ErrNotExist
	}
	stat := func(path string) (os.FileInfo, error) {
		if path == "/etc" || path == "/etc/systemd" || path == "/etc/systemd/system" {
			return provisioningFileInfo{mode: os.ModeDir | 0755, link: 1}, nil
		}
		if path == linuxBrokerServiceUnit && unit {
			return provisioningFileInfo{mode: 0644, link: 1}, nil
		}
		if present {
			for _, directory := range []OperatorDirectory{
				{Path: req.Runtime.Broker, Owner: req.Principals.Broker},
				{Path: req.Runtime.Controller, Owner: req.Principals.Controller},
				{Path: req.Runtime.Worker, Owner: req.Principals.Worker},
				{Path: req.Storage.StorageRoot, Owner: req.Principals.Broker},
			} {
				if path == directory.Path {
					return provisioningFileInfo{mode: os.ModeDir | 0700, uid: uint32(directory.Owner.UID), gid: uint32(directory.Owner.GID), link: 1}, nil
				}
			}
		}
		return nil, os.ErrNotExist
	}
	return linuxProvisionProbe{
		userByName: lookup, userByID: lookup, groupByName: groupLookup, groupByID: groupLookup,
		groupIDs: func(u *user.User) ([]string, error) { return []string{u.Gid}, nil },
		lstat:    stat,
	}
}

func TestLinuxProvisioningManifestDeterministicAndRetention(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, tc := range []struct {
		op      Operation
		present bool
		unit    bool
	}{
		{Install, false, false}, {Repair, true, true}, {Uninstall, true, true},
	} {
		t.Run(string(tc.op), func(t *testing.T) {
			req := operatorPreviewFixture()
			req.Operation = tc.op
			probe := linuxPlanProbe(req, tc.present, tc.unit)
			first, err := buildLinuxPlanWithProbe(req, probe)
			if err != nil {
				t.Fatal(err)
			}
			second, err := buildLinuxPlanWithProbe(req, probe)
			if err != nil || !reflect.DeepEqual(first, second) {
				t.Fatalf("unstable: err=%v", err)
			}
			encodedFirst, _ := json.Marshal(first)
			encodedSecond, _ := json.Marshal(second)
			if string(encodedFirst) != string(encodedSecond) ||
				!first.ReadOnly || first.ExecutionSupported || !first.OperatorApprovalRequired ||
				first.Operation != tc.op || first.Platform != req.Platform ||
				first.Unit.Present != tc.unit || first.Unit.MetadataVerified != tc.unit ||
				first.Unit.Path != linuxBrokerServiceUnit {
				t.Fatalf("unsafe or unstable manifest: %+v", first)
			}
			want := []LinuxProvisioningStepKind{StepReviewUnit}
			if tc.op == Uninstall {
				want[0] = StepReviewShutdown
			} else {
				principalKind, directoryKind := StepCreatePrincipal, StepCreateDirectory
				if tc.present {
					principalKind, directoryKind = StepVerifyPrincipal, StepVerifyDirectory
				}
				want = []LinuxProvisioningStepKind{
					principalKind, principalKind, principalKind,
					directoryKind, directoryKind, directoryKind, directoryKind,
					StepReviewUnit,
				}
			}
			want = append(want, StepPreserveArtifact, StepPreserveArtifact, StepPreserveArtifact, StepPreserveArtifact)
			if len(first.Steps) != len(want) {
				t.Fatalf("steps: %+v", first.Steps)
			}
			for i, step := range first.Steps {
				if step.Kind != want[i] || step.Target == "" {
					t.Fatalf("step %d = %+v, want %s", i, step, want[i])
				}
			}
			last := first.Steps[len(first.Steps)-4:]
			for i, path := range []string{req.Storage.KeyPath, req.Storage.DatabasePath, req.Storage.DatabasePath + "-wal", req.Storage.DatabasePath + "-shm"} {
				if last[i].Kind != StepPreserveArtifact || last[i].Target != path {
					t.Fatalf("protected artifact lost: %+v", last[i])
				}
			}
		})
	}
}

func TestLinuxProvisioningRejectsIdentityCollisionsAndMembership(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, tc := range []struct {
		name string
		edit func(*linuxProvisionProbe, OperatorPreviewRequest)
	}{
		{"uid_claimed_by_other_name", func(p *linuxProvisionProbe, r OperatorPreviewRequest) {
			p.userByID = func(string) (*user.User, error) {
				return &user.User{Username: "unexpected", Uid: "31001", Gid: "31001"}, nil
			}
		}},
		{"gid_claimed_by_other_group", func(p *linuxProvisionProbe, r OperatorPreviewRequest) {
			p.groupByID = func(string) (*user.Group, error) { return &user.Group{Name: "other", Gid: "31001"}, nil }
		}},
		{"partial_user_provision", func(p *linuxProvisionProbe, r OperatorPreviewRequest) {
			p.userByName = func(string) (*user.User, error) {
				return &user.User{Username: r.Principals.Broker.Account, Uid: "31001", Gid: "31001"}, nil
			}
		}},
		{"cross_role_group", func(p *linuxProvisionProbe, r OperatorPreviewRequest) {
			p.groupIDs = func(u *user.User) ([]string, error) {
				return []string{u.Gid, strconv.Itoa(r.Principals.Broker.GID)}, nil
			}
		}},
		{"root_group", func(p *linuxProvisionProbe, r OperatorPreviewRequest) {
			p.groupIDs = func(u *user.User) ([]string, error) { return []string{u.Gid, "0"}, nil }
		}},
		{"lookup_failure", func(p *linuxProvisionProbe, r OperatorPreviewRequest) {
			p.userByID = func(string) (*user.User, error) { return nil, errors.New("NSS unavailable") }
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := operatorPreviewFixture()
			probe := linuxPlanProbe(req, true, true)
			tc.edit(&probe, req)
			plan, err := buildLinuxPlanWithProbe(req, probe)
			if !errors.Is(err, ErrIdentity) || !reflect.DeepEqual(plan, LinuxProvisioningPlan{}) {
				t.Fatalf("bad identity accepted: plan=%+v err=%v", plan, err)
			}
		})
	}
}

func TestLinuxProvisioningRejectsUnsafeServiceUnitAndDirectory(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, tc := range []struct {
		name string
		path string
		info provisioningFileInfo
	}{
		{"unit_foreign_owner", linuxBrokerServiceUnit, provisioningFileInfo{mode: 0644, uid: 1000, link: 1}},
		{"unit_writable", linuxBrokerServiceUnit, provisioningFileInfo{mode: 0666, link: 1}},
		{"unit_symlink", linuxBrokerServiceUnit, provisioningFileInfo{mode: os.ModeSymlink | 0777, link: 1}},
		{"unit_hardlink", linuxBrokerServiceUnit, provisioningFileInfo{mode: 0644, link: 2}},
		{"systemd_parent_writable", "/etc/systemd/system", provisioningFileInfo{mode: os.ModeDir | 0777, link: 1}},
		{"systemd_parent_symlink", "/etc/systemd/system", provisioningFileInfo{mode: os.ModeSymlink | 0777, link: 1}},
		{"broker_directory_foreign", operatorPreviewFixture().Storage.StorageRoot, provisioningFileInfo{mode: os.ModeDir | 0700, uid: 1000, link: 1}},
		{"broker_directory_permissive", operatorPreviewFixture().Storage.StorageRoot, provisioningFileInfo{mode: os.ModeDir | 0755, uid: 31001, gid: 31001, link: 1}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := operatorPreviewFixture()
			probe := linuxPlanProbe(req, true, true)
			original := probe.lstat
			probe.lstat = func(path string) (os.FileInfo, error) {
				if path == tc.path {
					return tc.info, nil
				}
				return original(path)
			}
			plan, err := buildLinuxPlanWithProbe(req, probe)
			if !errors.Is(err, ErrUnsafePath) || !reflect.DeepEqual(plan, LinuxProvisioningPlan{}) {
				t.Fatalf("unsafe ownership accepted: plan=%+v err=%v", plan, err)
			}
		})
	}
}

func TestLinuxProvisioningPublicEntryPointRequiresPreviewAndPlatform(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	req.InspectionAcknowledged = false
	if _, err := BuildLinuxOperatorProvisioningPlan(req); !errors.Is(err, ErrInspectionAcknowledgementRequired) {
		t.Fatalf("unacknowledged build: %v", err)
	}
	req.InspectionAcknowledged = true
	req.Platform = PlatformWindows
	if _, err := BuildLinuxOperatorProvisioningPlan(req); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("non-Linux build: %v", err)
	}
}
