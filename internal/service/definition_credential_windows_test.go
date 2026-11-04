//go:build windows

package service

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf16"
)

func TestWindowsTaskLauncherRetainsCredentialRootAcrossBinaryReplacement(t *testing.T) {
	home := t.TempDir()
	configRoot := filepath.Join(home, "managed config")
	if err := os.MkdirAll(configRoot, 0700); err != nil {
		t.Fatal(err)
	}
	account := Account{Username: "synthetic-user", HomeDir: home}
	original, err := NewSpec(configRoot, filepath.Join(home, "old-cm.exe"), ScopeUser, account)
	if err != nil {
		t.Fatal(err)
	}
	updated, err := NewSpec(configRoot, filepath.Join(home, "new-cm.exe"), ScopeUser, account)
	if err != nil {
		t.Fatal(err)
	}
	if original.ID != updated.ID || original.ConfigRoot != updated.ConfigRoot {
		t.Fatal("executable rotation changed Windows service identity")
	}
	before, after := windowsLauncherBytes(original), windowsLauncherBytes(updated)
	if bytes.Equal(before, after) || len(after) < 4 || after[0] != 0xff || after[1] != 0xfe {
		t.Fatal("Windows restart did not regenerate the UTF-16 launcher")
	}
	decoded := make([]uint16, 0, (len(after)-2)/2)
	for index := 2; index < len(after); index += 2 {
		decoded = append(decoded, uint16(after[index])|uint16(after[index+1])<<8)
	}
	script := string(utf16.Decode(decoded))
	for _, required := range []string{"--config-dir", configRoot, updated.Binary} {
		if !strings.Contains(script, required) {
			t.Fatalf("Windows launcher omitted pinned runtime identity %q", required)
		}
	}
	for _, forbidden := range []string{"private-credential-do-not-export", ".master.key", "credentials.sqlite"} {
		if strings.Contains(script, forbidden) {
			t.Fatal("Windows launcher disclosed credential material or internal files")
		}
	}
	beforeXML, err := WindowsTaskXML(original)
	if err != nil {
		t.Fatal(err)
	}
	afterXML, err := WindowsTaskXML(updated)
	if err != nil {
		t.Fatal(err)
	}
	if beforeXML != afterXML || !strings.Contains(afterXML, configRoot) {
		t.Fatal("Windows Task Scheduler definition changed identity or lost launcher root")
	}
	launcherPath := windowsLauncherPath(original)
	if err := os.WriteFile(launcherPath, before, 0600); err != nil {
		t.Fatal(err)
	}
	matches, err := (windowsManager{}).DefinitionMatches(updated)
	if err != nil || matches {
		t.Fatalf("old Windows launcher was not recognized as outdated: %t %v", matches, err)
	}
}
