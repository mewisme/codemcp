//go:build darwin

package darwinprovision

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

type fakeCommands struct {
	responses map[string]string
	sequence  map[string][]string
	fail      map[string]bool
	calls     []string
}

func (f *fakeCommands) Run(_ context.Context, binary string, args ...string) ([]byte, error) {
	key := binary + " " + strings.Join(args, " ")
	f.calls = append(f.calls, key)
	if f.fail[key] {
		return nil, ErrUnsafe
	}
	if len(f.sequence[key]) > 0 {
		value := f.sequence[key][0]
		f.sequence[key] = f.sequence[key][1:]
		return []byte(value), nil
	}
	value, ok := f.responses[key]
	if !ok {
		return nil, fmt.Errorf("unexpected command: %s", key)
	}
	return []byte(value), nil
}

func TestDarwinCommandPolicy(t *testing.T) {
	ctx := context.Background()
	for _, binary := range []string{"/bin/sh", "/usr/bin/env", "/usr/bin/curl"} {
		if _, err := (SystemCommands{}).Run(ctx, binary, "ignored"); !errors.Is(err, ErrUnsafe) {
			t.Fatalf("unapproved command accepted: %s: %v", binary, err)
		}
	}
}

func TestRealProvisionerRejectsMockCommandAuthority(t *testing.T) {
	if !nativeCommands(SystemCommands{}) || !nativeCommands(&SystemCommands{}) || nativeCommands(&fakeCommands{}) {
		t.Fatal("command injection can bypass local authorization or codesign")
	}
}

func TestPinnedACLRejectsRelativeInodeReplacement(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "owned")
	if err := os.WriteFile(path, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	dirfd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(dirfd)
	filefd, err := unix.Openat(dirfd, "owned", unix.O_RDONLY|unix.O_NOFOLLOW, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(filefd)
	mock := &fakeCommands{responses: map[string]string{
		"/bin/ls -lde " + path: "-rw------- 1 root wheel 8 Oct 26 12:00 " + path + "\n",
	}}
	if err := pinnedACL(context.Background(), mock, dirfd, "owned", filefd, path); err != nil {
		t.Fatalf("unchanged inode rejected: %v", err)
	}
	if err := os.Rename(path, filepath.Join(root, "old")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("replacement"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := pinnedACL(context.Background(), mock, dirfd, "owned", filefd, path); !errors.Is(err, ErrUnsafe) {
		t.Fatalf("relative inode replacement accepted: %v", err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("old", path); err != nil {
		t.Fatal(err)
	}
	if err := pinnedACL(context.Background(), mock, dirfd, "owned", filefd, path); !errors.Is(err, ErrUnsafe) {
		t.Fatalf("symlink replacement accepted: %v", err)
	}
}
func TestControllerDirectoryServiceAttestation(t *testing.T) {
	id := testConfig().Controller
	read := "/usr/bin/dscl . -read /Users/mew UniqueID PrimaryGroupID"
	all := "/usr/bin/dscl . -list /Users UniqueID"
	for _, tc := range []struct {
		name    string
		details string
		users   string
		valid   bool
	}{
		{"valid", "UniqueID: 501\nPrimaryGroupID: 20\n", "root 0\nmew 501\nnobody -2\n", true},
		{"duplicate", "UniqueID: 501\nUniqueID: 501\nPrimaryGroupID: 20\n", "mew 501\n", false},
		{"wrong UID", "UniqueID: 502\nPrimaryGroupID: 20\n", "mew 501\n", false},
		{"collision", "UniqueID: 501\nPrimaryGroupID: 20\n", "mew 501\nother 501\n", false},
		{"wrong account", "UniqueID: 501\nPrimaryGroupID: 20\n", "other 501\n", false},
		{"invalid line", "UniqueID: 501\nPrimaryGroupID: 20\n", "root 0\nmew 501 123\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mock := &fakeCommands{responses: map[string]string{read: tc.details, all: tc.users}}
			err := verifyController(context.Background(), mock, id)
			if (err == nil) != tc.valid {
				t.Fatalf("unexpected identity result: %v", err)
			}
			if len(mock.calls) == 0 {
				t.Fatal("did not inspect installed directory records")
			}
		})
	}
}

func TestControllerNeverInheritsProtectedServiceGroups(t *testing.T) {
	c := testConfig()
	for _, tc := range []struct {
		name   string
		groups string
		valid  bool
	}{
		{"ordinary-admin", "20 12 61 80\n", true},
		{"broker-membership", "20 420 80\n", false},
		{"worker-membership", "20 421\n", false},
		{"root-membership", "0 20\n", false},
		{"missing-primary", "80 12\n", false},
		{"duplicate-primary", "20 20\n", false},
		{"unknown-group", "20 invalid\n", false},
		{"empty", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mock := &fakeCommands{responses: map[string]string{"/usr/bin/id -G mew": tc.groups}}
			err := verifyControllerGroupIsolation(context.Background(), mock, c)
			if (err == nil) != tc.valid || len(mock.calls) != 1 {
				t.Fatalf("controller group isolation groups=%q err=%v calls=%v", tc.groups, err, mock.calls)
			}
		})
	}
}

func TestPrivateDirectoryGroupsHaveNoAliasesOrMembers(t *testing.T) {
	r := Resource{Kind: Account, Name: BrokerName, UID: 420, GID: 420}
	for _, tc := range []struct {
		name   string
		record string
		valid  bool
	}{
		{"dedicated", "PrimaryGroupID: 420\nRecordName: _codemcp_broker\nGeneratedUID: TEST\n", true},
		{"wrong-gid", "PrimaryGroupID: 421\nRecordName: _codemcp_broker\n", false},
		{"wrong-name", "PrimaryGroupID: 420\nRecordName: staff\n", false},
		{"duplicate-gid", "PrimaryGroupID: 420\nPrimaryGroupID: 420\nRecordName: _codemcp_broker\n", false},
		{"alias", "PrimaryGroupID: 420\nRecordName: _codemcp_broker\n extra\n", false},
		{"explicit-members", "PrimaryGroupID: 420\nRecordName: _codemcp_broker\nGroupMembership: mew\n", false},
		{"empty-member-attribute", "PrimaryGroupID: 420\nRecordName: _codemcp_broker\nGroupMembers:\n", false},
		{"no-name", "PrimaryGroupID: 420\n", false},
		{"empty", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := validPrivateGroupRecord([]byte(tc.record), r); got != tc.valid {
				t.Fatalf("unsafe directory group accepted=%t: %q", got, tc.record)
			}
		})
	}
}
func TestACLAttestationFailsClosed(t *testing.T) {
	path := "/Library/LaunchDaemons"
	key := "/bin/ls -lde " + path
	for _, tc := range []struct {
		listing string
		pass    bool
	}{
		{"drwxr-xr-x 2 root wheel 64 Oct 26 09:00 /Library/LaunchDaemons\n", true},
		{"drwxr-xr-x+ 2 root wheel 64 Oct 26 09:00 /Library/LaunchDaemons\n 0: user:someone allow write\n", false},
		{"-rw-rw-rw- 1 root wheel 64 name\n", true},
		{"", false},
		{"unexpected message\n", false},
	} {
		mock := &fakeCommands{responses: map[string]string{key: tc.listing}}
		err := safeACL(context.Background(), mock, path)
		if (err == nil) != tc.pass {
			t.Fatalf("ACL %q unexpectedly %v", tc.listing, err)
		}
	}
}

func TestLaunchdProcessIdentityUsesTrustedFixedLabels(t *testing.T) {
	for _, tc := range []struct {
		name        string
		plist       string
		field       string
		value       string
		allow       bool
		changePID   bool
		changeStart bool
	}{
		{name: "broker", plist: BrokerPlist, allow: true},
		{name: "helper", plist: HelperPlist, allow: true},
		{name: "wrong-broker-uid", plist: BrokerPlist, field: "uid=", value: "421"},
		{name: "wrong-helper-uid", plist: HelperPlist, field: "uid=", value: "420"},
		{name: "elevated-broker-euid", plist: BrokerPlist, field: "euid=", value: "0"},
		{name: "switched-broker-gid", plist: BrokerPlist, field: "gid=", value: "421"},
		{name: "elevated-broker-egid", plist: BrokerPlist, field: "egid=", value: "0"},
		{name: "helper-gid-mismatch", plist: HelperPlist, field: "gid=", value: "421"},
		{name: "helper-egid-mismatch", plist: HelperPlist, field: "egid=", value: "421"},
		{name: "unexpected-path", plist: BrokerPlist, field: "comm=", value: HelperExecutable},
		{name: "unexpected-pid", plist: HelperPlist, field: "pid", value: "1"},
		{name: "recycled-pid", plist: BrokerPlist, changePID: true},
		{name: "recycled-same-pid", plist: BrokerPlist, changeStart: true},
		{name: "nested-only-pid", plist: BrokerPlist, field: "pid", value: "nested"},
		{name: "invalid-start-time", plist: BrokerPlist, field: "lstart=", value: "unknown"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			label := BrokerLabel
			if tc.plist == HelperPlist {
				label = HelperLabel
			}
			path := BrokerExecutable
			uid, gid := uint64(420), uint64(420)
			if tc.plist == HelperPlist {
				path = HelperExecutable
				uid, gid = 0, 0
			}
			base := "/bin/ps -o "
			mock := &fakeCommands{responses: map[string]string{
				"/bin/launchctl print system/" + label: "    pid = 1234\n",
				base + "uid= -p 1234":                  fmt.Sprint(uid),
				base + "euid= -p 1234":                 fmt.Sprint(uid),
				base + "gid= -p 1234":                  fmt.Sprint(gid),
				base + "egid= -p 1234":                 fmt.Sprint(gid),
				base + "comm= -p 1234":                 path,
				base + "lstart= -p 1234":               "Mon Oct 26 12:00:00 2026\n",
			}, sequence: map[string][]string{}}
			if tc.field == "pid" {
				if tc.value == "nested" {
					mock.responses["/bin/launchctl print system/"+label] = "        pid = 1234\n"
				} else {
					mock.responses["/bin/launchctl print system/"+label] = "    pid = " + tc.value + "\n"
				}
			} else if tc.field != "" {
				mock.responses[base+tc.field+" -p 1234"] = tc.value
			}
			if tc.changePID {
				mock.sequence["/bin/launchctl print system/"+label] = []string{"    pid = 1234\n", "    pid = 5678\n"}
			}
			if tc.changeStart {
				mock.sequence[base+"lstart= -p 1234"] = []string{"Mon Oct 26 12:00:00 2026\n", "Mon Oct 26 12:01:00 2026\n"}
			}
			host := NewSystemHost(mock)
			err := host.checkLaunchedProcess(context.Background(), "system/"+label, path, uid, gid)
			if (err == nil) != tc.allow {
				t.Fatalf("launch process principal %s: %v", tc.name, err)
			}
			if tc.allow && len(mock.calls) != 9 {
				t.Fatalf("unexpected process checks: %+v", mock.calls)
			}
		})
	}
}

func TestUnadmittedLaunchIsRejectedBeforeCommands(t *testing.T) {
	mock := &fakeCommands{}
	h := NewSystemHost(mock)
	for _, op := range []Operation{Install, Repair, Uninstall} {
		if err := h.launch(context.Background(), op, Resource{Kind: Plist, Name: HelperPlist}); !errors.Is(err, ErrAuthority) {
			t.Fatalf("unauthorized %s accepted: %v", op, err)
		}
	}
	if len(mock.calls) != 0 {
		t.Fatalf("launched before durable admission: %v", mock.calls)
	}
}

func TestRollbackRejectsUnrecordedResource(t *testing.T) {
	p, err := Preview(testConfig(), Install)
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.CreateTemp(t.TempDir(), "journal-")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	h := NewSystemHost(&fakeCommands{})
	h.journal = f
	h.proposal = p
	h.mutated = map[string]bool{}
	if err := h.Undo(context.Background(), Install, p.Resources[0]); !errors.Is(err, ErrUnsafe) {
		t.Fatalf("rollback removed unrecorded resource: %v", err)
	}
}

func TestBinarySignatureRequirementPinning(t *testing.T) {
	for _, tc := range []struct {
		name   string
		digest string
		team   string
		valid  bool
	}{
		{"valid", strings.Repeat("a", 64), "ABCDE12345", true},
		{"uppercase-hash", strings.Repeat("A", 64), "ABCDE12345", false},
		{"invalid-hash", strings.Repeat("g", 64), "ABCDE12345", false},
		{"invalid-team", strings.Repeat("a", 64), "ABCDE1234!", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := BinarySignature{SHA256: tc.digest, TeamID: tc.team}
			if s.valid() != tc.valid {
				t.Fatalf("incorrect binary signature validation: %+v", s)
			}
		})
	}
	if got := signingRequirement(BrokerLabel, "ABCDE12345"); !strings.Contains(got, `identifier "`+BrokerLabel+`"`) ||
		!strings.Contains(got, `certificate leaf[subject.OU] = "ABCDE12345"`) {
		t.Fatalf("unexpected signed requirement: %q", got)
	}
}
func TestWorkerGroupIsolation(t *testing.T) {
	for _, tc := range []struct {
		groups  string
		users   string
		allowed bool
	}{
		{"421\n", "mew 20\n" + WorkerName + " 421\n", true},
		{"421 20\n", "mew 20\n" + WorkerName + " 421\n", false},
		{"421 80\n", "mew 20\n" + WorkerName + " 421\n", false},
		{"421 420\n", "mew 20\n" + WorkerName + " 421\n", false},
		{"421\n", "mew 20\n" + WorkerName + " 421\nother 421\n", false},
	} {
		mock := &fakeCommands{responses: map[string]string{
			"/usr/bin/id -G mew":                          "20 80\n",
			"/usr/bin/id -G " + WorkerName:                tc.groups,
			"/usr/bin/dscl . -list /Users PrimaryGroupID": tc.users,
		}}
		host := NewSystemHost(mock)
		host.config = testConfig()
		err := host.checkMembership(context.Background(), Resource{Kind: Account, Name: WorkerName, UID: 421, GID: 421})
		if (err == nil) != tc.allowed {
			t.Fatalf("%q groups unexpectedly allowed=%v error=%v", tc.groups, tc.allowed, err)
		}
	}
}

func TestNativeMutationRequiresExactApprovedResource(t *testing.T) {
	p, err := Preview(testConfig(), Install)
	if err != nil {
		t.Fatal(err)
	}
	journal, err := os.CreateTemp(t.TempDir(), "scope-")
	if err != nil {
		t.Fatal(err)
	}
	defer journal.Close()
	h := NewSystemHost(&fakeCommands{})
	h.proposal = p
	h.journal = journal
	if !h.admitted(Install, p.Resources[0]) {
		t.Fatal("approved resource rejected")
	}
	if h.admitted(Repair, p.Resources[0]) || h.admitted(Uninstall, p.Resources[0]) {
		t.Fatal("wrong operation admitted")
	}
	forged := p.Resources[0]
	forged.UID++
	if h.admitted(Install, forged) {
		t.Fatal("forged UID admitted")
	}
	forged = p.Resources[2]
	forged.Name = "/Library/LaunchDaemons/evil.plist"
	if h.admitted(Install, forged) {
		t.Fatal("arbitrary launchd path admitted")
	}
}
