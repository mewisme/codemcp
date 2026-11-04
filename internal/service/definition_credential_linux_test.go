//go:build linux

package service

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSystemdReconcilesExecutableWithoutChangingCredentialRoot(t *testing.T) {
	home := t.TempDir()
	configRoot := filepath.Join(home, "managed config")
	initialBinary := filepath.Join(home, "bin", "original-cm")
	nextBinary := filepath.Join(home, "bin", "new-cm")
	account := Account{Username: "synthetic-user", UID: "1000", GID: "1000", HomeDir: home}
	original, err := NewSpec(configRoot, initialBinary, ScopeUser, account)
	if err != nil {
		t.Fatal(err)
	}
	updated, err := NewSpec(configRoot, nextBinary, ScopeUser, account)
	if err != nil {
		t.Fatal(err)
	}
	original.EnvironmentHash = "snapshot-identity-123"
	updated.EnvironmentHash = original.EnvironmentHash
	if original.ID != updated.ID || original.ConfigRoot != updated.ConfigRoot || original.Binary == updated.Binary {
		t.Fatalf("binary restart changed service identity: before=%+v after=%+v", original, updated)
	}
	before, after := LinuxUnit(original), LinuxUnit(updated)
	if before == after ||
		!strings.Contains(after, systemdQuote(updated.Binary)) ||
		!strings.Contains(after, systemdQuote(configRoot)) ||
		!strings.Contains(after, systemdQuote("--config-dir")) {
		t.Fatalf("updated systemd unit did not retain root while changing executable")
	}
	for _, content := range []string{before, after} {
		for _, forbidden := range []string{"private-credential-do-not-export", ".master.key", "state/credentials.sqlite"} {
			if strings.Contains(content, forbidden) {
				t.Fatalf("systemd service definition disclosed protected storage material")
			}
		}
	}
	unit := linuxUnitPath(original)
	if err := os.MkdirAll(filepath.Dir(unit), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(unit, []byte(before), 0600); err != nil {
		t.Fatal(err)
	}
	manager := linuxManager{}
	match, err := manager.DefinitionMatches(updated)
	if err != nil || match {
		t.Fatalf("changed binary was not identified for service definition reconciliation: %t %v", match, err)
	}
	if err := os.WriteFile(unit, []byte(after), 0600); err != nil {
		t.Fatal(err)
	}
	match, err = manager.DefinitionMatches(updated)
	if err != nil || !match {
		t.Fatalf("updated service definition did not reconcile: %t %v", match, err)
	}
}
