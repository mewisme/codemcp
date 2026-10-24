//go:build linux

package service

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInstalledLinuxRootOwnershipRejectsStoppedAliasWithoutRekeying(t *testing.T) {
	base := t.TempDir()
	config := filepath.Join(base, "config")
	if err := os.Mkdir(config, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(base, "alias")
	if err := os.Symlink(config, alias); err != nil {
		t.Skipf("directory symlinks unavailable: %v", err)
	}
	userUnits := filepath.Join(base, "user-units")
	systemUnits := filepath.Join(base, "system-units")
	for _, dir := range []string{userUnits, systemUnits} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	dirs := map[Scope]string{ScopeUser: userUnits, ScopeSystem: systemUnits}
	for _, scope := range []Scope{ScopeUser, ScopeSystem} {
		t.Run(string(scope), func(t *testing.T) {
			owner := Spec{ID: ID(config, scope), Scope: scope, ConfigRoot: config, Binary: filepath.Join(base, "cm"), EnvironmentHash: "unchanged", Account: Account{Username: "fixture-user"}}
			dir := dirs[scope]
			path := filepath.Join(dir, owner.ID+".service")
			data := []byte(LinuxUnit(owner))
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Fatal(err)
			}
			selected := Spec{ID: ID(alias, ScopeUser), Scope: ScopeUser, ConfigRoot: alias}
			if err := checkInstalledLinuxRootOwnership(selected, dirs); err == nil || !strings.Contains(err.Error(), owner.ID) {
				t.Fatalf("installed stopped %s alias was not rejected: %v", scope, err)
			}
			if stored, err := os.ReadFile(path); err != nil || string(stored) != string(data) {
				t.Fatalf("installed unit changed: data=%q err=%v", stored, err)
			}
			if err := checkInstalledLinuxRootOwnership(owner, dirs); err != nil {
				t.Fatalf("original installed ID rejected: %v", err)
			}
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestInstalledLinuxRootOwnershipFailsClosedOnTamperedDefinition(t *testing.T) {
	dir := t.TempDir()
	config := filepath.Join(t.TempDir(), "config")
	if err := os.Mkdir(config, 0700); err != nil {
		t.Fatal(err)
	}
	owner := Spec{ID: ID(config, ScopeUser), Scope: ScopeUser, ConfigRoot: config, Binary: filepath.Join(t.TempDir(), "cm")}
	path := filepath.Join(dir, owner.ID+".service")
	for _, content := range []string{
		strings.Replace(LinuxUnit(owner), "NoNewPrivileges=true", "NoNewPrivileges=false", 1),
		"[Service]\nExecStart=/tmp/other\n",
	} {
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		if err := checkInstalledLinuxRootOwnership(owner, map[Scope]string{ScopeUser: dir}); err == nil {
			t.Fatal("tampered owned unit was accepted")
		}
	}
}

func TestInstalledLinuxRootOwnershipRejectsHistoricalStoppedAlias(t *testing.T) {
	config := filepath.Join(t.TempDir(), "config")
	if err := os.Mkdir(config, 0700); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	legacyID := strings.Replace(ID(config, ScopeUser), "cm-user-", "chatgpt-mcp-user-", 1)
	legacy := Spec{ID: legacyID, Scope: ScopeUser, ConfigRoot: config, Binary: filepath.Join(t.TempDir(), "cm")}
	unit := strings.Replace(LinuxUnit(legacy), "Description=CodeMCP managed runtime", "Description=ChatGPT MCP managed runtime", 1)
	if err := os.WriteFile(filepath.Join(dir, legacyID+".service"), []byte(unit), 0600); err != nil {
		t.Fatal(err)
	}
	selected := Spec{ID: ID(config, ScopeUser), Scope: ScopeUser, ConfigRoot: config}
	if err := checkInstalledLinuxRootOwnership(selected, map[Scope]string{ScopeUser: dir}); err == nil || !strings.Contains(err.Error(), legacyID) {
		t.Fatalf("historical installed unit was missed or automatically rekeyed: %v", err)
	}
}
