//go:build linux

package provision

import (
	"encoding/json"
	"errors"
	"os"
	"os/user"
	"reflect"
	"strconv"
	"strings"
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
					return &user.User{Username: p.Account, Uid: strconv.Itoa(p.UID), Gid: strconv.Itoa(p.GID), HomeDir: "/nonexistent"}, nil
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
		switch path {
		case "/", "/run", "/run/codemcp", "/run/codemcp/operator-preview",
			"/var", "/var/lib", "/var/lib/codemcp", "/var/lib/codemcp/operator-preview":
			return provisioningFileInfo{mode: os.ModeDir | 0755, link: 1}, nil
		}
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
		getent: func(database, key string) (string, bool, error) {
			if !present {
				return "", false, nil
			}
			for _, p := range principals {
				switch database {
				case "passwd":
					if key == p.Account || key == strconv.Itoa(p.UID) {
						return p.Account + ":x:" + strconv.Itoa(p.UID) + ":" + strconv.Itoa(p.GID) + ":service:/nonexistent:/usr/sbin/nologin", true, nil
					}
				case "group":
					if key == p.Account || key == strconv.Itoa(p.GID) {
						return p.Account + ":x:" + strconv.Itoa(p.GID) + ":", true, nil
					}
				}
			}
			return "", false, nil
		},
		lstat: stat,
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

func TestLinuxProvisioningRequiresNSSServiceAccountProvenance(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, tc := range []struct {
		name string
		edit func(*linuxProvisionProbe, OperatorPreviewRequest)
	}{
		{"interactive_shell", func(p *linuxProvisionProbe, r OperatorPreviewRequest) {
			base := p.getent
			p.getent = func(db, key string) (string, bool, error) {
				value, present, err := base(db, key)
				if db == "passwd" && present {
					return strings.Replace(value, "/usr/sbin/nologin", "/bin/bash", 1), true, nil
				}
				return value, present, err
			}
		}},
		{"interactive_home", func(p *linuxProvisionProbe, r OperatorPreviewRequest) {
			base := p.getent
			p.getent = func(db, key string) (string, bool, error) {
				value, present, err := base(db, key)
				if db == "passwd" && present {
					return strings.Replace(value, "/nonexistent", "/home/operator", 1), true, nil
				}
				return value, present, err
			}
		}},
		{"private_group_contains_foreign_member", func(p *linuxProvisionProbe, r OperatorPreviewRequest) {
			base := p.getent
			p.getent = func(db, key string) (string, bool, error) {
				value, present, err := base(db, key)
				if db == "group" && present {
					return value + "operator", true, nil
				}
				return value, present, err
			}
		}},
		{"raw_nss_name_id_disagree", func(p *linuxProvisionProbe, r OperatorPreviewRequest) {
			base := p.getent
			p.getent = func(db, key string) (string, bool, error) {
				value, present, err := base(db, key)
				if db == "passwd" && key == strconv.Itoa(r.Principals.Broker.UID) {
					return "foreign:x:31001:31001:service:/nonexistent:/usr/sbin/nologin", true, nil
				}
				return value, present, err
			}
		}},
		{"nss_missing_despite_go_lookup", func(p *linuxProvisionProbe, r OperatorPreviewRequest) {
			p.getent = func(string, string) (string, bool, error) { return "", false, nil }
		}},
		{"nss_failure", func(p *linuxProvisionProbe, r OperatorPreviewRequest) {
			p.getent = func(string, string) (string, bool, error) { return "", false, errors.New("NSS backend unavailable") }
		}},
		{"nss_probe_unavailable", func(p *linuxProvisionProbe, r OperatorPreviewRequest) { p.getent = nil }},
		{"non_service_home_in_go_lookup", func(p *linuxProvisionProbe, r OperatorPreviewRequest) {
			base := p.userByName
			p.userByName = func(key string) (*user.User, error) {
				account, err := base(key)
				if err == nil {
					copy := *account
					copy.HomeDir = "/home/operator"
					return &copy, nil
				}
				return account, err
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := operatorPreviewFixture()
			probe := linuxPlanProbe(req, true, true)
			tc.edit(&probe, req)
			result, err := buildLinuxPlanWithProbe(req, probe)
			if !errors.Is(err, ErrIdentity) || !reflect.DeepEqual(result, LinuxProvisioningPlan{}) {
				t.Fatalf("untrusted service identity accepted: %+v %v", result, err)
			}
		})
	}
	for _, op := range []Operation{Install, Repair, Uninstall} {
		t.Run(string(op)+"_absent_nss_collision", func(t *testing.T) {
			req := operatorPreviewFixture()
			req.Operation = op
			probe := linuxPlanProbe(req, false, false)
			probe.getent = func(db, key string) (string, bool, error) {
				if db == "passwd" && key == req.Principals.Broker.Account {
					return "foreign:x:31001:31001:service:/nonexistent:/usr/sbin/nologin", true, nil
				}
				return "", false, nil
			}
			if _, err := buildLinuxPlanWithProbe(req, probe); !errors.Is(err, ErrIdentity) {
				t.Fatalf("missing account collision accepted for %s: %v", op, err)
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

func TestLinuxProvisioningRejectsUntrustedPrivateDirectoryAncestors(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, op := range []Operation{Install, Repair, Uninstall} {
		for _, tc := range []struct {
			name    string
			path    string
			info    provisioningFileInfo
			missing bool
		}{
			{"runtime_parent_world_writable", "/run/codemcp/operator-preview", provisioningFileInfo{mode: os.ModeDir | 0777}, false},
			{"runtime_parent_foreign_owner", "/run/codemcp/operator-preview", provisioningFileInfo{mode: os.ModeDir | 0755, uid: 1000}, false},
			{"runtime_parent_foreign_group", "/run/codemcp/operator-preview", provisioningFileInfo{mode: os.ModeDir | 0755, gid: 1000}, false},
			{"runtime_parent_symlink", "/run/codemcp/operator-preview", provisioningFileInfo{mode: os.ModeSymlink | 0777}, false},
			{"storage_parent_group_writable", "/var/lib/codemcp/operator-preview", provisioningFileInfo{mode: os.ModeDir | 0775}, false},
			{"storage_parent_setgid", "/var/lib/codemcp/operator-preview", provisioningFileInfo{mode: os.ModeDir | os.ModeSetgid | 0755}, false},
			{"storage_root_prefix_missing", "/var/lib", provisioningFileInfo{}, true},
			{"runtime_root_prefix_missing", "/run", provisioningFileInfo{}, true},
		} {
			t.Run(string(op)+"_"+tc.name, func(t *testing.T) {
				req := operatorPreviewFixture()
				req.Operation = op
				probe := linuxPlanProbe(req, true, true)
				base := probe.lstat
				probe.lstat = func(path string) (os.FileInfo, error) {
					if path == tc.path {
						if tc.missing {
							return nil, os.ErrNotExist
						}
						return tc.info, nil
					}
					return base(path)
				}
				plan, err := buildLinuxPlanWithProbe(req, probe)
				if !errors.Is(err, ErrUnsafePath) || !reflect.DeepEqual(plan, LinuxProvisioningPlan{}) {
					t.Fatalf("untrusted directory ancestor was accepted: %+v %v", plan, err)
				}
			})
		}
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
