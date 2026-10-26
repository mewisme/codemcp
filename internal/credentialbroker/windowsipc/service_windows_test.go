//go:build windows

package windowsipc

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsServiceRequiresDedicatedAccountAndActualSCMProcess(t *testing.T) {
	for _, sid := range []string{"S-1-5-18", "S-1-5-19", "S-1-5-20", "S-1-5-32-544", "S-1-1-0", "S-1-5-11", "S-1-5-21-10-20-30-500", "S-1-5-21-10-20-30-999"} {
		if dedicatedBrokerSID(sid) {
			t.Fatalf("shared or privileged principal accepted: %s", sid)
		}
	}
	for _, sid := range []string{"S-1-5-21-10-20-30-1001", "S-1-5-80-10-20-30-40-50"} {
		if !dedicatedBrokerSID(sid) {
			t.Fatalf("dedicated principal rejected: %s", sid)
		}
	}
	principal, err := windows.StringToSid("S-1-5-21-10-20-30-1001")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		pid  uint32
	}{{"", 1}, {"broker.test", 0}, {"unprovisioned-service-name", 1}} {
		if !errors.Is(verifyBrokerService(tc.name, principal, tc.pid, fixture().BrokerImageSHA256), ErrDenied) {
			t.Fatal("unregistered or invalid service passed SCM check")
		}
	}
}

func TestWindowsServiceExecutableRejectsAmbiguousSources(t *testing.T) {
	for _, tc := range []struct {
		command string
		want    string
	}{
		{`"C:\Program Files\CodeMCP\windowsbroker.exe" --serve`, `C:\Program Files\CodeMCP\windowsbroker.exe`},
		{`C:\CodeMCP\windowsbroker.exe --serve`, `C:\CodeMCP\windowsbroker.exe`},
		{`C:\Program Files\CodeMCP\windowsbroker.exe --serve`, ""},
		{`cmd.exe /c C:\CodeMCP\windowsbroker.exe --serve`, ""},
		{`\\server\share\windowsbroker.exe --serve`, ""},
		{`"C:\CodeMCP\windowsbroker.exe"`, ""},
		{`"C:\CodeMCP\windowsbroker.exe" --serve "`, ""},
		{`%TEMP%\windowsbroker.exe --serve`, ""},
	} {
		got, err := serviceExecutable(tc.command)
		if tc.want == "" && (!errors.Is(err, ErrDenied) || got != "") {
			t.Errorf("ambiguous service image accepted: %q", tc.command)
		} else if tc.want != "" && (err != nil || got != tc.want) {
			t.Errorf("valid service source rejected: %q: %v", tc.command, err)
		}
	}
}

func TestWindowsServiceExecutableDigestDeniesSubstitution(t *testing.T) {
	path := filepath.Join(t.TempDir(), "broker.exe")
	if err := os.WriteFile(path, []byte("isolated Windows source proof"), 0600); err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte("isolated Windows source proof"))
	want := hex.EncodeToString(digest[:])
	if err := verifyImageDigest(path, want); err != nil {
		t.Fatalf("pinned executable rejected: %v", err)
	}
	if err := verifyImageDigest(path, fixture().BrokerImageSHA256); !errors.Is(err, ErrDenied) {
		t.Fatal("substituted executable accepted")
	}
	if err := os.WriteFile(path, []byte("modified Windows source proof"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := verifyImageDigest(path, want); !errors.Is(err, ErrDenied) {
		t.Fatal("modified executable accepted with stale digest")
	}
}
