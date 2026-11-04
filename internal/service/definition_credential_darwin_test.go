//go:build darwin

package service

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLaunchdDefinitionReconcilesBinaryWithStableCredentialRoot(t *testing.T) {
	home := t.TempDir()
	configRoot := filepath.Join(home, "managed config")
	account := Account{Username: "synthetic-user", UID: "501", HomeDir: home}
	original, err := NewSpec(configRoot, filepath.Join(home, "old-cm"), ScopeUser, account)
	if err != nil {
		t.Fatal(err)
	}
	updated, err := NewSpec(configRoot, filepath.Join(home, "new-cm"), ScopeUser, account)
	if err != nil {
		t.Fatal(err)
	}
	if original.ID != updated.ID || original.ConfigRoot != updated.ConfigRoot {
		t.Fatal("launchd binary replacement changed credential service identity")
	}
	before, after := DarwinPlist(original), DarwinPlist(updated)
	if before == after || !strings.Contains(after, updated.Binary) ||
		!strings.Contains(after, configRoot) || !strings.Contains(after, "--config-dir") {
		t.Fatal("launchd plist changed binary without preserving config-root arguments")
	}
	for _, forbidden := range []string{"private-credential-do-not-export", ".master.key", "credentials.sqlite", "<key>UserName</key>"} {
		if strings.Contains(after, forbidden) {
			t.Fatal("launchd user agent disclosed secrets or changed user principal")
		}
	}
	path := darwinPlistPath(original)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(before), 0600); err != nil {
		t.Fatal(err)
	}
	recognized, err := (darwinManager{}).DefinitionMatches(updated)
	if err != nil || recognized {
		t.Fatalf("old launchd plist not detected as outdated: %t %v", recognized, err)
	}
	if err := os.WriteFile(path, []byte(after), 0600); err != nil {
		t.Fatal(err)
	}
	recognized, err = (darwinManager{}).DefinitionMatches(updated)
	if err != nil || !recognized {
		t.Fatalf("updated launchd plist failed reconciliation: %t %v", recognized, err)
	}
}
