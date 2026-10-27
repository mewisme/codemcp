//go:build linux

package provision

import (
	"errors"
	"os"
	"os/user"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

func socketAccessFixture() OperatorPreviewRequest {
	req := operatorPreviewFixture()
	req.SocketAccess = &OperatorSocketAccess{
		Path:  "/run/codemcp/operator-preview/ipc/broker.sock",
		Group: "cm_broker_ipc", GID: 31004,
	}
	return req
}

func socketAccessProbe(req OperatorPreviewRequest) linuxProvisionProbe {
	probe := linuxPlanProbe(req, true, true)
	baseGetent := probe.getent
	probe.getent = func(database, key string) (string, bool, error) {
		if database == "group" && (key == req.SocketAccess.Group || key == strconv.Itoa(req.SocketAccess.GID)) {
			return req.SocketAccess.Group + ":x:" + strconv.Itoa(req.SocketAccess.GID) + ":" + req.Principals.Controller.Account, true, nil
		}
		return baseGetent(database, key)
	}
	groupByName := probe.groupByName
	probe.groupByName = func(name string) (*user.Group, error) {
		if name == req.SocketAccess.Group {
			return &user.Group{Name: name, Gid: strconv.Itoa(req.SocketAccess.GID)}, nil
		}
		return groupByName(name)
	}
	probe.groupByID = func(gid string) (*user.Group, error) {
		if gid == strconv.Itoa(req.SocketAccess.GID) {
			return &user.Group{Name: req.SocketAccess.Group, Gid: gid}, nil
		}
		return groupByName(gid)
	}
	probe.groupIDs = func(account *user.User) ([]string, error) {
		groups := []string{account.Gid}
		if account.Username == req.Principals.Controller.Account {
			groups = append(groups, strconv.Itoa(req.SocketAccess.GID))
		}
		return groups, nil
	}
	base := probe.lstat
	probe.lstat = func(path string) (os.FileInfo, error) {
		switch path {
		case "/", "/run", "/run/codemcp", "/run/codemcp/operator-preview":
			return provisioningFileInfo{mode: os.ModeDir | 0755, link: 1}, nil
		case filepath.Dir(req.SocketAccess.Path):
			return provisioningFileInfo{
				mode: os.ModeDir | os.ModeSetgid | 0710, uid: uint32(req.Principals.Broker.UID),
				gid: uint32(req.SocketAccess.GID), link: 1,
			}, nil
		case req.SocketAccess.Path:
			return provisioningFileInfo{
				mode: os.ModeSocket | 0660, uid: uint32(req.Principals.Broker.UID),
				gid: uint32(req.SocketAccess.GID), link: 1,
			}, nil
		default:
			return base(path)
		}
	}
	return probe
}

func TestSocketAccessPreviewPreservesPrivateStorageAndLegacyContract(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	legacy, err := PreviewOperatorProvisioning(operatorPreviewFixture())
	if err != nil || legacy.SocketAccess != nil || len(legacy.OwnedDirectories) != 4 {
		t.Fatalf("legacy preview changed: %+v %v", legacy, err)
	}
	req := socketAccessFixture()
	for _, op := range []Operation{Install, Repair, Uninstall} {
		req.Operation = op
		preview, err := PreviewOperatorProvisioning(req)
		if err != nil {
			t.Fatal(err)
		}
		if preview.SocketAccess == nil || preview.SocketAccess.DirectoryMode != "02710" ||
			preview.SocketAccess.EndpointMode != "0660" || len(preview.OwnedDirectories) != 5 ||
			len(preview.Actions) != 15 || !preview.ReadOnly || !preview.OperatorReviewRequired {
			t.Fatalf("incomplete socket preview: %+v", preview)
		}
		socketDir := preview.OwnedDirectories[4]
		if socketDir.Mode != "02710" || socketDir.Group != req.SocketAccess.Group ||
			socketDir.Owner != req.Principals.Broker || socketDir.GroupGID != req.SocketAccess.GID {
			t.Fatalf("socket owner and group not separate: %+v", socketDir)
		}
		for _, private := range preview.OwnedDirectories[:4] {
			if private.Mode != "0700" || private.Group != "" {
				t.Fatalf("private directory broadened: %+v", private)
			}
		}
		for _, step := range preview.Actions {
			if step.Automatic {
				t.Fatalf("unexpected mutating action: %+v", step)
			}
		}
	}
}

func TestSocketAccessPreviewRejectsCrossDomainOrUnsafeGroup(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, tc := range []struct {
		name string
		edit func(*OperatorPreviewRequest)
		want error
	}{
		{"primary_gid", func(r *OperatorPreviewRequest) { r.SocketAccess.GID = r.Principals.Worker.GID }, ErrIdentity},
		{"root_gid", func(r *OperatorPreviewRequest) { r.SocketAccess.GID = 0 }, ErrIdentity},
		{"group_name_collision", func(r *OperatorPreviewRequest) { r.SocketAccess.Group = r.Principals.Controller.Account }, ErrIdentity},
		{"invalid_group", func(r *OperatorPreviewRequest) { r.SocketAccess.Group = "unsafe/group" }, ErrIdentity},
		{"nested_private_broker", func(r *OperatorPreviewRequest) { r.SocketAccess.Path = r.Runtime.Broker + "/ipc/broker.sock" }, ErrUnsafePath},
		{"nested_private_storage", func(r *OperatorPreviewRequest) { r.SocketAccess.Path = r.Storage.StorageRoot + "/ipc/broker.sock" }, ErrUnsafePath},
		{"operator_config_overlap", func(r *OperatorPreviewRequest) { r.OperatorConfigRoots[0] = filepath.Dir(r.SocketAccess.Path) }, ErrUnsafePath},
		{"missing_directory", func(r *OperatorPreviewRequest) { r.SocketAccess.Path = "/run/codemcp/broker.sock" }, ErrUnsafePath},
		{"outside_runtime", func(r *OperatorPreviewRequest) { r.SocketAccess.Path = "/tmp/broker.sock" }, ErrUnsafePath},
		{"long_unix_path", func(r *OperatorPreviewRequest) {
			r.SocketAccess.Path = "/run/codemcp/" + strings.Repeat("a", 90) + "/broker.sock"
		}, ErrUnsafePath},
		{"noncanonical_path", func(r *OperatorPreviewRequest) { r.SocketAccess.Path += "/../broker.sock" }, ErrUnsafePath},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := socketAccessFixture()
			tc.edit(&req)
			result, err := PreviewOperatorProvisioning(req)
			if !errors.Is(err, tc.want) || !reflect.DeepEqual(result, OperatorPreview{}) {
				t.Fatalf("unsafe socket access accepted: %+v %v", result, err)
			}
		})
	}
}

func TestLinuxSocketAccessProofIsReviewOnly(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := socketAccessFixture()
	probe := socketAccessProbe(req)
	plan, err := buildLinuxPlanWithProbe(req, probe)
	if err != nil {
		t.Fatal(err)
	}
	if plan.SocketAccess == nil || !plan.SocketAccess.GroupPresent ||
		!plan.SocketAccess.ControllerMembershipVerified || !plan.SocketAccess.WorkerExclusionVerified ||
		!plan.SocketAccess.DirectoryVerified || !plan.SocketAccess.EndpointVerified ||
		plan.SocketAccess.VerificationBlocker != "effective_service_and_group_exclusivity_unverified" ||
		plan.ExecutionSupported || !plan.OperatorApprovalRequired || !plan.ReadOnly {
		t.Fatalf("static proof incorrectly accepted as activation: %+v", plan)
	}
	if got := plan.Unit.RequiredDirectives["ReadWritePaths"]; got !=
		req.Runtime.Broker+" "+req.Storage.StorageRoot+" "+filepath.Dir(req.SocketAccess.Path) {
		t.Fatalf("systemd must allow separate socket path: %q", got)
	}
	legacyUnit := fixtureServiceContents(operatorPreviewFixture())
	if err := validateLinuxUnitContentsWithPolicy(legacyUnit, req, nil); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("systemd policy without socket write access passed: %v", err)
	}
	if err := validateLinuxUnitContentsWithPolicy(fixtureServiceContents(req), req, nil); err != nil {
		t.Fatalf("systemd policy with separate socket directory rejected: %v", err)
	}
	seen := map[LinuxProvisioningStepKind]bool{}
	for _, step := range plan.Steps {
		seen[step.Kind] = true
		if step.Target == filepath.Dir(req.SocketAccess.Path) &&
			(step.Mode != "02710" || step.Principal != req.Principals.Broker ||
				step.GroupGID != req.SocketAccess.GID || step.Group != req.SocketAccess.Group) {
			t.Fatalf("socket directory mode: %+v", step)
		}
	}
	if !seen[StepReviewSocketGroup] || !seen[StepReviewSocket] {
		t.Fatalf("missing socket access review actions: %+v", plan.Steps)
	}
	legacy, err := buildLinuxPlanWithProbe(operatorPreviewFixture(), linuxPlanProbe(operatorPreviewFixture(), true, true))
	if err != nil || legacy.SocketAccess != nil || len(legacy.Steps) != 12 {
		t.Fatalf("legacy plan changed: %+v %v", legacy, err)
	}
}

func TestLinuxSocketAccessRejectsUnsafeExistingMetadataAndMembership(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := socketAccessFixture()
	for _, tc := range []struct {
		name string
		edit func(*linuxProvisionProbe)
		want error
	}{
		{"controller_missing_membership", func(p *linuxProvisionProbe) {
			p.groupIDs = func(u *user.User) ([]string, error) { return []string{u.Gid}, nil }
		}, ErrIdentity},
		{"worker_socket_group_member", func(p *linuxProvisionProbe) {
			p.groupIDs = func(u *user.User) ([]string, error) {
				if u.Username == req.Principals.Worker.Account || u.Username == req.Principals.Controller.Account {
					return []string{u.Gid, strconv.Itoa(req.SocketAccess.GID)}, nil
				}
				return []string{u.Gid}, nil
			}
		}, ErrIdentity},
		{"socket_group_reverse_collision", func(p *linuxProvisionProbe) {
			p.groupByID = func(string) (*user.Group, error) {
				return &user.Group{Name: "other", Gid: strconv.Itoa(req.SocketAccess.GID)}, nil
			}
		}, ErrIdentity},
		{"socket_group_partial_provision", func(p *linuxProvisionProbe) {
			p.groupByID = func(string) (*user.Group, error) { return nil, os.ErrNotExist }
		}, ErrIdentity},
		{"socket_group_lookup_error", func(p *linuxProvisionProbe) {
			p.groupByName = func(string) (*user.Group, error) { return nil, errors.New("NSS unavailable") }
		}, ErrIdentity},
		{"socket_dir_no_setgid", func(p *linuxProvisionProbe) {
			probeSetSocketStat(p, filepath.Dir(req.SocketAccess.Path),
				provisioningFileInfo{mode: os.ModeDir | 0710, uid: uint32(req.Principals.Broker.UID), gid: uint32(req.SocketAccess.GID)})
		}, ErrUnsafePath},
		{"socket_dir_broad_group", func(p *linuxProvisionProbe) {
			probeSetSocketStat(p, filepath.Dir(req.SocketAccess.Path),
				provisioningFileInfo{mode: os.ModeDir | os.ModeSetgid | 0750, uid: uint32(req.Principals.Broker.UID), gid: uint32(req.SocketAccess.GID)})
		}, ErrUnsafePath},
		{"socket_dir_foreign_gid", func(p *linuxProvisionProbe) {
			probeSetSocketStat(p, filepath.Dir(req.SocketAccess.Path),
				provisioningFileInfo{mode: os.ModeDir | os.ModeSetgid | 0710, uid: uint32(req.Principals.Broker.UID), gid: 1})
		}, ErrUnsafePath},
		{"parent_symlink", func(p *linuxProvisionProbe) {
			probeSetSocketStat(p, "/run/codemcp/operator-preview", provisioningFileInfo{mode: os.ModeSymlink | 0777})
		}, ErrUnsafePath},
		{"parent_group_writable", func(p *linuxProvisionProbe) {
			probeSetSocketStat(p, "/run/codemcp/operator-preview", provisioningFileInfo{mode: os.ModeDir | 0775})
		}, ErrUnsafePath},
		{"parent_blocks_controller", func(p *linuxProvisionProbe) {
			probeSetSocketStat(p, "/run/codemcp/operator-preview",
				provisioningFileInfo{mode: os.ModeDir | 0700, uid: uint32(req.Principals.Broker.UID)})
		}, ErrUnsafePath},
		{"endpoint_foreign_uid", func(p *linuxProvisionProbe) {
			probeSetSocketStat(p, req.SocketAccess.Path, provisioningFileInfo{mode: os.ModeSocket | 0660, uid: 8, gid: uint32(req.SocketAccess.GID), link: 1})
		}, ErrUnsafePath},
		{"endpoint_world_writable", func(p *linuxProvisionProbe) {
			probeSetSocketStat(p, req.SocketAccess.Path, provisioningFileInfo{mode: os.ModeSocket | 0666, uid: uint32(req.Principals.Broker.UID), gid: uint32(req.SocketAccess.GID), link: 1})
		}, ErrUnsafePath},
		{"endpoint_symlink", func(p *linuxProvisionProbe) {
			probeSetSocketStat(p, req.SocketAccess.Path, provisioningFileInfo{mode: os.ModeSymlink | 0777, link: 1})
		}, ErrUnsafePath},
		{"endpoint_hardlink", func(p *linuxProvisionProbe) {
			probeSetSocketStat(p, req.SocketAccess.Path, provisioningFileInfo{mode: os.ModeSocket | 0660, uid: uint32(req.Principals.Broker.UID), gid: uint32(req.SocketAccess.GID), link: 2})
		}, ErrUnsafePath},
		{"endpoint_setgid", func(p *linuxProvisionProbe) {
			probeSetSocketStat(p, req.SocketAccess.Path, provisioningFileInfo{mode: os.ModeSocket | os.ModeSetgid | 0660, uid: uint32(req.Principals.Broker.UID), gid: uint32(req.SocketAccess.GID), link: 1})
		}, ErrUnsafePath},
	} {
		t.Run(tc.name, func(t *testing.T) {
			probe := socketAccessProbe(req)
			tc.edit(&probe)
			result, err := buildLinuxPlanWithProbe(req, probe)
			if !errors.Is(err, tc.want) || !reflect.DeepEqual(result, LinuxProvisioningPlan{}) {
				t.Fatalf("unsafe socket accepted: %+v %v", result.SocketAccess, err)
			}
		})
	}
}

func TestLinuxSocketAccessRequiresExclusiveNSSGroupMembership(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := socketAccessFixture()
	for _, tc := range []struct {
		name   string
		change func(*linuxProvisionProbe)
	}{
		{"unexpected_operator_member", func(probe *linuxProvisionProbe) {
			original := probe.getent
			probe.getent = func(db, key string) (string, bool, error) {
				value, present, err := original(db, key)
				if db == "group" && (key == req.SocketAccess.Group || key == strconv.Itoa(req.SocketAccess.GID)) {
					return value + ",operator", true, nil
				}
				return value, present, err
			}
		}},
		{"worker_explicitly_listed", func(probe *linuxProvisionProbe) {
			original := probe.getent
			probe.getent = func(db, key string) (string, bool, error) {
				value, present, err := original(db, key)
				if db == "group" && (key == req.SocketAccess.Group || key == strconv.Itoa(req.SocketAccess.GID)) {
					return value + "," + req.Principals.Worker.Account, true, nil
				}
				return value, present, err
			}
		}},
		{"unexpected_group_primary", func(probe *linuxProvisionProbe) {
			original := probe.getent
			probe.getent = func(db, key string) (string, bool, error) {
				value, present, err := original(db, key)
				if db == "group" && (key == req.SocketAccess.Group || key == strconv.Itoa(req.SocketAccess.GID)) {
					return strings.Replace(value, req.SocketAccess.Group, "foreign", 1), true, nil
				}
				return value, present, err
			}
		}},
		{"group_name_gid_collision", func(probe *linuxProvisionProbe) {
			original := probe.getent
			probe.getent = func(db, key string) (string, bool, error) {
				if db == "group" && key == strconv.Itoa(req.SocketAccess.GID) {
					return "foreign:x:31004:cm_controller", true, nil
				}
				return original(db, key)
			}
		}},
		{"group_lookup_failed", func(probe *linuxProvisionProbe) {
			probe.getent = func(string, string) (string, bool, error) { return "", false, errors.New("NSS not available") }
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			probe := socketAccessProbe(req)
			tc.change(&probe)
			got, err := buildLinuxPlanWithProbe(req, probe)
			if !errors.Is(err, ErrIdentity) || !reflect.DeepEqual(got, LinuxProvisioningPlan{}) {
				t.Fatalf("unexpected IPC group authorization: %+v %v", got.SocketAccess, err)
			}
		})
	}
}

func TestLinuxSocketAccessAbsentProvisioningNeverAttests(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := socketAccessFixture()
	probe := linuxPlanProbe(req, false, false)
	result, err := buildLinuxPlanWithProbe(req, probe)
	if err != nil || result.SocketAccess == nil ||
		result.SocketAccess.GroupPresent || result.SocketAccess.DirectoryVerified ||
		result.SocketAccess.EndpointVerified ||
		result.SocketAccess.VerificationBlocker != "socket_access_group_unprovisioned" ||
		result.ExecutionSupported {
		t.Fatalf("unprovisioned state passed: %+v %v", result, err)
	}
}

func TestLinuxSocketAccessAbsentEndpointRequiresRuntimeAttestation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := socketAccessFixture()
	probe := socketAccessProbe(req)
	base := probe.lstat
	probe.lstat = func(path string) (os.FileInfo, error) {
		if path == req.SocketAccess.Path {
			return nil, os.ErrNotExist
		}
		return base(path)
	}
	plan, err := buildLinuxPlanWithProbe(req, probe)
	if err != nil || plan.SocketAccess == nil || !plan.SocketAccess.DirectoryVerified ||
		plan.SocketAccess.EndpointVerified || plan.SocketAccess.VerificationBlocker != "socket_endpoint_not_present" ||
		plan.ExecutionSupported {
		t.Fatalf("missing endpoint was attested: %+v %v", plan.SocketAccess, err)
	}
}

func TestLinuxSocketAliasInspectionRejectsIntermediateSymlink(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	root := t.TempDir()
	actual := filepath.Join(root, "actual")
	if err := os.Mkdir(actual, 0700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "alias")
	if err := os.Symlink(actual, link); err != nil {
		t.Fatal(err)
	}
	if err := inspectOperatorPathAliases(nil, nil, filepath.Join(link, "ipc"), filepath.Join(link, "ipc", "broker.sock")); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("socket parent symlink accepted: %v", err)
	}
}

func probeSetSocketStat(probe *linuxProvisionProbe, target string, info provisioningFileInfo) {
	base := probe.lstat
	probe.lstat = func(path string) (os.FileInfo, error) {
		if path == target {
			return info, nil
		}
		return base(path)
	}
}
