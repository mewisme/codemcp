//go:build darwin

package worker

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func TestDarwinAuthorityRequiresRootAndExactLease(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := syntheticWorkerConfig()
	if darwinHelperPrivileges() != nil {
		if _, err := NewDarwinPrivilegedAuthority(cfg); !errors.Is(err, ErrUnprovisioned) {
			t.Fatalf("unprivileged authority accepted: %v", err)
		}
		a := &DarwinPrivilegedAuthority{config: cfg}
		lease := RootLease{Request: req, File: FileIdentity{Device: 1, Inode: 2}}
		if err := a.ProvisionRoot(t.Context(), lease); !errors.Is(err, ErrUnprovisioned) {
			t.Fatal(err)
		}
		if _, err := a.InspectWorkerAccess(t.Context(), lease, cfg.OperatorConfigRoots); !errors.Is(err, ErrUnprovisioned) {
			t.Fatal(err)
		}
		if err := a.ReleaseRoot(t.Context(), lease); !errors.Is(err, ErrUnprovisioned) {
			t.Fatal(err)
		}
	}
	var missing *DarwinPrivilegedAuthority
	if err := missing.ProvisionRoot(t.Context(), RootLease{}); !errors.Is(err, ErrUnprovisioned) {
		t.Fatal(err)
	}
	for _, name := range []string{"", ".", "..", "../other", "home/cache"} {
		if _, err := darwinOpenChild(-1, name); !errors.Is(err, ErrUnsafePath) {
			t.Fatalf("unsafe child path accepted: %q: %v", name, err)
		}
	}
}

func darwinAuthorityFixture(t *testing.T) (*DarwinPrivilegedAuthority, RootLease) {
	t.Helper()
	if os.Getenv("CM_DARWIN_WORKER_AUTHORITY_TEST") != "1" {
		t.Skip("opt in on an isolated Darwin root helper host with three preprovisioned distinct accounts")
	}
	if err := darwinHelperPrivileges(); err != nil {
		t.Fatal(err)
	}
	lookup := func(key string) (uint32, uint32) {
		t.Helper()
		id := os.Getenv(key)
		account, err := user.LookupId(id)
		if err != nil || account.Uid != id {
			t.Fatalf("preprovisioned fixture identity missing: %s", key)
		}
		uid, ue := strconv.ParseUint(account.Uid, 10, 32)
		gid, ge := strconv.ParseUint(account.Gid, 10, 32)
		if ue != nil || ge != nil || !knownUnixPrincipal(uint32(uid), uint32(gid)) {
			t.Fatalf("invalid fixture principal: %s", key)
		}
		return uint32(uid), uint32(gid)
	}
	bUID, bGID := lookup("CM_DARWIN_TEST_BROKER_UID")
	cUID, cGID := lookup("CM_DARWIN_TEST_CONTROLLER_UID")
	wUID, wGID := lookup("CM_DARWIN_TEST_WORKER_UID")
	t.Setenv("TMPDIR", "/private/tmp")
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{filepath.Dir(base), base} {
		if err := os.Chmod(path, 0755); err != nil {
			t.Fatal(err)
		}
	}
	cfg := Config{BrokerUID: bUID, BrokerGID: bGID, ControllerUID: cUID, ControllerGID: cGID,
		StagingParent: filepath.Join(base, "staging"), LeaseDir: filepath.Join(base, "leases"),
		OperatorConfigRoots: []string{filepath.Join(base, "operator")}}
	req := Request{WorkspaceID: "ws-fixture", AttemptID: "attempt-fixture", WorkspaceRoot: filepath.Join(base, "workspace"),
		Root: filepath.Join(cfg.StagingParent, "worker"), WorkerUID: wUID, WorkerGID: wGID}
	if err := validateRequest(cfg, req); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{cfg.StagingParent, cfg.LeaseDir, cfg.OperatorConfigRoots[0], req.WorkspaceRoot, req.Root} {
		mode := os.FileMode(0700)
		if path == cfg.StagingParent || path == req.WorkspaceRoot {
			mode = 0755
		}
		if err := os.Mkdir(path, mode); err != nil {
			t.Fatal(err)
		}
		if path != cfg.StagingParent {
			uid, gid := cUID, cGID
			if path == cfg.LeaseDir {
				uid, gid = bUID, bGID
			}
			if err := os.Chown(path, int(uid), int(gid)); err != nil {
				t.Fatal(err)
			}
		}
	}
	file, err := inspectRoot(req.Root, cfg, cUID, cGID)
	if err != nil {
		t.Fatal(err)
	}
	lease := RootLease{Request: req, File: file}
	j := &leaseJournal{Version: 1, ConfigID: leaseConfigID(cfg), Records: map[string]leaseRecord{req.Root: {Lease: lease, State: "pending"}}}
	darwinWriteLeaseFixture(t, cfg, j)
	a, err := NewDarwinPrivilegedAuthority(cfg)
	if err != nil {
		t.Fatal(err)
	}
	a.cleanup.Store(cleanupStoreFixture(t, cfg))
	return a, lease
}

func darwinWriteLeaseFixture(t *testing.T, cfg Config, j *leaseJournal) {
	t.Helper()
	data, err := json.Marshal(j)
	if err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string][]byte{leaseJournalFile: data, leaseLockFile: nil} {
		path := filepath.Join(cfg.LeaseDir, name)
		if err := os.WriteFile(path, body, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chown(path, int(cfg.BrokerUID), int(cfg.BrokerGID)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDarwinPrivilegedWorkerHandoffAccessAndRelease(t *testing.T) {
	a, lease := darwinAuthorityFixture(t)
	if err := a.ProvisionRoot(t.Context(), lease); err != nil {
		t.Fatal(err)
	}
	if _, err := a.InspectWorkerAccess(t.Context(), lease, a.config.OperatorConfigRoots); err != nil {
		t.Fatal(err)
	}
	parent, err := inspectStagingParentIdentity(a.config)
	if err != nil {
		t.Fatal(err)
	}
	j := &leaseJournal{Version: 1, ConfigID: leaseConfigID(a.config), Records: map[string]leaseRecord{
		lease.Request.Root: {Lease: lease, State: "releasing", ReleaseParent: parent, SupervisorID: strings.Repeat("a", 64)}}}
	darwinWriteLeaseFixture(t, a.config, j)
	if err := a.ReleaseRoot(t.Context(), lease); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("unattested process scope released: %v", err)
	}
	record := j.Records[lease.Request.Root]
	record.SupervisorID = ""
	j.Records[lease.Request.Root] = record
	darwinWriteLeaseFixture(t, a.config, j)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := a.ReleaseRoot(ctx, lease); err == nil {
		t.Fatal("cancelled release accepted")
	}
	if err := a.ReleaseRoot(t.Context(), lease); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(lease.Request.Root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("worker root retained: %v", err)
	}
	var st unix.Stat_t
	if unix.Lstat(a.config.OperatorConfigRoots[0], &st) != nil || st.Uid != a.config.ControllerUID {
		t.Fatal("operator root changed during worker cleanup")
	}
}
