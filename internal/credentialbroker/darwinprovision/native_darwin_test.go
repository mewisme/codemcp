//go:build darwin

package darwinprovision

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
)

type fakeCommands struct {
	responses map[string]string
	fail      map[string]bool
	calls     []string
}

func (f *fakeCommands) Run(_ context.Context, binary string, args ...string) ([]byte, error) {
	key := binary + " " + strings.Join(args, " ")
	f.calls = append(f.calls, key)
	if f.fail[key] {
		return nil, ErrUnsafe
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
		name  string
		plist string
		uid   string
		allow bool
	}{
		{"broker", BrokerPlist, "420", true},
		{"helper", HelperPlist, "0", true},
		{"wrong-broker", BrokerPlist, "421", false},
		{"wrong-helper", HelperPlist, "420", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			label := BrokerLabel
			if tc.plist == HelperPlist {
				label = HelperLabel
			}
			mock := &fakeCommands{responses: map[string]string{
				"/bin/launchctl bootstrap system " + tc.plist: "",
				"/bin/launchctl print system/" + label:        "    pid = 1234\n",
				"/bin/ps -o uid= -p 1234":                     tc.uid + "\n",
			}}
			host := NewSystemHost(mock)
			host.brokerUID = 420
			err := host.launch(context.Background(), Install, Resource{Kind: Plist, Name: tc.plist})
			if (err == nil) != tc.allow {
				t.Fatalf("launch process uid %s: %v", tc.uid, err)
			}
			if len(mock.calls) != 3 {
				t.Fatalf("unexpected command sequence: %+v", mock.calls)
			}
		})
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
