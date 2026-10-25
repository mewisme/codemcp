//go:build linux

package linuxbackend

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker/osprovision"
)

func approvalFixture(t *testing.T) (*ApprovalAuthority, string) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	dir := filepath.Join(t.TempDir(), "approvals")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	fd, err := unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	a, err := newApprovalAuthority(fd, os.Geteuid(), os.Getegid(), func() int { return 0 }, func() bool { return true })
	if err != nil {
		unix.Close(fd)
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Close() })
	return a, dir
}

func approvalProposal() osprovision.Proposal {
	return osprovision.Proposal{Platform: "linux", Operation: osprovision.Install, Resources: []osprovision.Resource{
		{Kind: osprovision.Principal, Name: "cm_broker", UID: 32550, GID: 32550},
	}}
}

func TestApprovalReceiptOneTimeDurableAndScoped(t *testing.T) {
	a, dir := approvalFixture(t)
	ctx := context.Background()
	p := approvalProposal()
	r, err := a.issueForOperator(ctx, p, "loginuid:1000")
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Authorize(ctx, p.Operation, &p.Resources[0]); !errors.Is(err, osprovision.ErrAuthority) {
		t.Fatal("unapproved context authorized", err)
	}
	scoped, err := a.Approve(ctx, p, r)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Authorize(scoped, p.Operation, &p.Resources[0]); err != nil {
		t.Fatal(err)
	}
	foreign := p.Resources[0]
	foreign.UID++
	if err := a.Authorize(scoped, p.Operation, &foreign); !errors.Is(err, osprovision.ErrAuthority) {
		t.Fatal("resource not in approved proposal accepted", err)
	}
	a.FinishApproval(scoped)
	if err := a.Authorize(scoped, p.Operation, &p.Resources[0]); !errors.Is(err, osprovision.ErrAuthority) {
		t.Fatal("closed approval context was reused", err)
	}
	if _, err := a.Approve(ctx, p, r); !errors.Is(err, osprovision.ErrAuthority) {
		t.Fatal("receipt replay accepted", err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".spent-"+receiptName(r))); err != nil {
		t.Fatalf("durable spent tombstone absent: %v", err)
	}
	fd, err := unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		t.Fatal(err)
	}
	b, err := newApprovalAuthority(fd, os.Geteuid(), os.Getegid(), func() int { return 0 }, func() bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if _, err := b.Approve(ctx, p, r); !errors.Is(err, osprovision.ErrAuthority) {
		t.Fatal("restarted authority accepted spent approval", err)
	}
	if _, err := a.issueForOperator(ctx, p, "uid:1000"); !errors.Is(err, osprovision.ErrAuthority) {
		t.Fatal("unverified operator issued receipt", err)
	}
}

func TestApprovalReceiptTamperSymlinkExpiryAndConcurrentReplay(t *testing.T) {
	for _, tc := range []struct {
		name   string
		tamper func(*testing.T, string, osprovision.Receipt)
	}{
		{"world-readable", func(t *testing.T, dir string, r osprovision.Receipt) {
			if err := os.Chmod(filepath.Join(dir, ".approved-"+receiptName(r)), 0644); err != nil {
				t.Fatal(err)
			}
		}},
		{"symlink", func(t *testing.T, dir string, r osprovision.Receipt) {
			file := filepath.Join(dir, ".approved-"+receiptName(r))
			if err := os.Remove(file); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink("/etc/passwd", file); err != nil {
				t.Fatal(err)
			}
		}},
		{"expired", func(t *testing.T, dir string, r osprovision.Receipt) {
			file := filepath.Join(dir, ".approved-"+receiptName(r))
			data, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			var record storedApproval
			if err := json.Unmarshal(data, &record); err != nil {
				t.Fatal(err)
			}
			record.ExpiresAt = time.Now().Add(-time.Minute).Unix()
			data, _ = json.Marshal(record)
			if err := os.WriteFile(file, data, 0600); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, dir := approvalFixture(t)
			p := approvalProposal()
			r, err := a.issueForOperator(context.Background(), p, "loginuid:1000")
			if err != nil {
				t.Fatal(err)
			}
			tc.tamper(t, dir, r)
			if _, err := a.Approve(context.Background(), p, r); !errors.Is(err, osprovision.ErrAuthority) {
				t.Fatal("tampered approval accepted", err)
			}
		})
	}
	a, _ := approvalFixture(t)
	p := approvalProposal()
	r, err := a.issueForOperator(context.Background(), p, "loginuid:1000")
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	success := make(chan bool, 24)
	for i := 0; i < 24; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := a.Approve(context.Background(), p, r)
			success <- err == nil
		}()
	}
	wg.Wait()
	close(success)
	count := 0
	for ok := range success {
		if ok {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("one-shot approval used %d times", count)
	}
}

func TestRootAttestationRejectsRemappedIdentity(t *testing.T) {
	for _, tc := range []string{"0 0 65536", "0 100000 65536", "0 0 4294967295\n1 1 1", "", "bad map"} {
		if initialIDMap(tc) {
			t.Fatalf("accepted namespace map %q", tc)
		}
	}
	if !initialIDMap("         0          0 4294967295\n") {
		t.Fatal("initial namespace mapping refused")
	}
}

type fixturePrincipals struct {
	state PrincipalState
	calls []string
	fail  string
}

func (f *fixturePrincipals) Inspect(_ context.Context, r osprovision.Resource) (PrincipalState, error) {
	return f.state, nil
}
func (f *fixturePrincipals) AddGroup(_ context.Context, r osprovision.Resource) error {
	f.calls = append(f.calls, "groupadd")
	if f.fail == "groupadd" {
		return errors.New("groupadd failed")
	}
	f.state.GroupExists = true
	f.state.GroupEmpty = true
	f.state.UID = r.UID
	f.state.GID = r.GID
	return nil
}
func (f *fixturePrincipals) AddUser(_ context.Context, r osprovision.Resource) error {
	f.calls = append(f.calls, "useradd")
	if f.fail == "useradd" {
		return errors.New("useradd failed")
	}
	f.state.UserExists = true
	f.state.UID, f.state.GID = r.UID, r.GID
	return nil
}
func (f *fixturePrincipals) DeleteUser(_ context.Context, r osprovision.Resource) error {
	f.calls = append(f.calls, "userdel")
	if f.fail == "userdel" {
		return errors.New("userdel failed")
	}
	f.state.UserExists = false
	return nil
}
func (f *fixturePrincipals) DeleteGroup(_ context.Context, r osprovision.Resource) error {
	f.calls = append(f.calls, "groupdel")
	if f.fail == "groupdel" {
		return errors.New("groupdel failed")
	}
	f.state.GroupExists = false
	return nil
}

func TestPrincipalsRootlessLifecycleAndForeignAccountRefusal(t *testing.T) {
	b, root, _, _ := setupBackend(t, osprovision.Install)
	mock := &fixturePrincipals{}
	b.config.Principals = mock
	r := osprovision.Resource{Kind: osprovision.Principal, Name: "cm_worker", UID: 32551, GID: 32551}
	if err := b.Create(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	seen, err := b.Inspect(context.Background(), r)
	if err != nil || !seen.OperatorOwned || !seen.Exists {
		t.Fatalf("created principal: %+v %v", seen, err)
	}
	if err := b.Create(context.Background(), r); err == nil {
		t.Fatal("duplicate principal added")
	}
	fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		t.Fatal(err)
	}
	u, err := newWithRoot(fd, os.Geteuid(), os.Getegid(), os.Geteuid, Config{Operation: osprovision.Uninstall, Gate: &testGate{allow: true}, Principals: mock})
	if err != nil {
		t.Fatal(err)
	}
	defer u.Close()
	if err := u.Remove(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	if mock.state.UserExists || mock.state.GroupExists {
		t.Fatal("principal not deleted")
	}
	mock.state = PrincipalState{UserExists: true, GroupExists: true, UID: r.UID, GID: r.GID, GroupEmpty: true}
	if _, err := b.Inspect(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	if err := u.Remove(context.Background(), r); !errors.Is(err, osprovision.ErrUnsafe) {
		t.Fatal("foreign principal deleted", err)
	}
}

func TestPrincipalsRollbackOnUseraddFailure(t *testing.T) {
	b, _, _, _ := setupBackend(t, osprovision.Install)
	mock := &fixturePrincipals{fail: "useradd"}
	b.config.Principals = mock
	r := osprovision.Resource{Kind: osprovision.Principal, Name: "cm_broker", UID: 32552, GID: 32552}
	if err := b.Create(context.Background(), r); err == nil {
		t.Fatal("useradd failure accepted")
	}
	if mock.state.GroupExists || mock.state.UserExists {
		t.Fatal("orphaned group after failed useradd")
	}
}

func TestPendingPrincipalGroupReplayWithFakeAccounts(t *testing.T) {
	b, root, _, _ := setupBackend(t, osprovision.Install)
	manager := &fixturePrincipals{}
	b.config.Principals = manager
	r := osprovision.Resource{Kind: osprovision.Principal, Name: "cm_worker", UID: 32555, GID: 32555}
	parent, name, missing, err := b.intentParent(r, true)
	if err != nil || missing {
		t.Fatalf("principal intent parent: %v %v", missing, err)
	}
	if err := b.beginIntent(parent, name, osprovision.Install, r); err != nil {
		t.Fatal(err)
	}
	unix.Close(parent)
	if err := manager.AddGroup(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	before, err := b.Inspect(context.Background(), r)
	if err != nil || !before.Exists || before.OperatorOwned {
		t.Fatalf("partial account unexpectedly owned: %+v %v", before, err)
	}
	if err := b.ReplayPending(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	if manager.state.GroupExists || manager.state.UserExists {
		t.Fatalf("partial account persisted after explicit replay: %+v", manager.state)
	}
	if _, err := os.Stat(filepath.Join(root, "var/lib/codemcp/.cm_worker.principal.codemcp-intent")); !os.IsNotExist(err) {
		t.Fatalf("pending principal intent persisted: %v", err)
	}
	if err := b.Create(context.Background(), r); err != nil {
		t.Fatalf("recovered principal could not be installed: %v", err)
	}
}

func TestApprovalOperatorRequiresAuditedNonRootLogin(t *testing.T) {
	for _, operator := range []string{"uid:0", "loginuid:0", "loginuid:4294967295", "loginuid:0001", "loginuid:-1", "loginuid:root", "loginuid:4294967296", ""} {
		if validOperator(operator) {
			t.Fatalf("unsafe audit identity accepted: %q", operator)
		}
	}
	for _, operator := range []string{"loginuid:1", "loginuid:1000", "loginuid:4294967294"} {
		if !validOperator(operator) {
			t.Fatalf("valid operator refused: %q", operator)
		}
	}
	if _, err := verifiedLoginUID(-1); !errors.Is(err, osprovision.ErrAuthority) {
		t.Fatalf("negative peer PID accepted: %v", err)
	}
}

func TestInterruptedPrincipalUninstallFinishesOnlyExactOwnedIdentity(t *testing.T) {
	install, root, _, _ := setupBackend(t, osprovision.Install)
	manager := &fixturePrincipals{}
	install.config.Principals = manager
	r := osprovision.Resource{Kind: osprovision.Principal, Name: "cm_broker", UID: 32561, GID: 32561}
	if err := install.Create(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		t.Fatal(err)
	}
	uninstall, err := newWithRoot(fd, os.Geteuid(), os.Getegid(), os.Geteuid,
		Config{Operation: osprovision.Uninstall, Gate: &testGate{allow: true}, Principals: manager})
	if err != nil {
		t.Fatal(err)
	}
	defer uninstall.Close()
	parent, name, missing, err := uninstall.intentParent(r, false)
	if err != nil || missing {
		t.Fatalf("principal journal unavailable: %v %v", missing, err)
	}
	if err := uninstall.beginIntent(parent, name, osprovision.Uninstall, r); err != nil {
		t.Fatal(err)
	}
	unix.Close(parent)
	if err := manager.DeleteUser(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	if err := uninstall.ReplayPending(context.Background(), r); err != nil {
		t.Fatalf("approved replay could not finish partial uninstall: %v", err)
	}
	if manager.state.UserExists || manager.state.GroupExists {
		t.Fatalf("unfinished principal after root replay: %+v", manager.state)
	}
	if err := uninstall.ReplayPending(context.Background(), r); err != nil {
		t.Fatalf("repeated replay was not harmless: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "var/lib/codemcp/.cm_broker.principal.codemcp-intent")); !os.IsNotExist(err) {
		t.Fatalf("principal replay intent still present: %v", err)
	}
}
